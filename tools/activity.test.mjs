import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ActivityStore, dayAt, validDay, classifyTask, redactLog } from '../lib/activity-store.mjs'

const account = 'sample@example.invalid'
const summary = { collected: 18, finished: true, accounts: [{ email: account, success: true, initialPoints: 100, finalPoints: 118, collectedPoints: 18 }] }
const entry = (title, message, extra = {}) => ({ title, message, account, platform: 'MOBILE', level: 'info', ...extra })

function store(t, options) {
    const instance = new ActivityStore(':memory:', options)
    t.after(() => instance.close())
    return instance
}

test('dates follow the server timezone and reject invalid calendar dates', () => {
    assert.equal(dayAt(Date.parse('2026-10-26T16:20:00Z'), 'Asia/Shanghai'), '2026-10-27')
    assert.equal(dayAt(Date.parse('2026-10-26T16:20:00Z'), 'UTC'), '2026-10-26')
    assert.equal(validDay('2026-02-31'), false)
    assert.equal(validDay('2026-10-26'), true)
    assert.equal(validDay('../data'), false)
})

test('task states distinguish processing, confirmed completion, and prior completion', () => {
    assert.equal(classifyTask(entry('DAILY-SET', 'Finished processing "Daily Set" items')).status, 'processed')
    assert.equal(classifyTask(entry('DAILY-SET', 'All "Daily Set" items have already been completed')).status, 'already_done')
    assert.equal(classifyTask(entry('READ-TO-EARN', 'Skipping: App access token not available')).status, 'skipped')
    assert.equal(classifyTask(entry('READ-TO-EARN', 'Read article 1/2 | pointsGained=5 | currentBalance=105')).points, null)
    assert.equal(classifyTask(entry('READ-TO-EARN', 'Completed Read to Earn | pointsGained=10 | currentBalance=110')).points, 10)
    assert.equal(classifyTask(entry('DAILY-CHECK-IN', 'Daily Check-In completed but no points gained | pointsGained=0 | currentBalance=100')).points, 0)
    assert.equal(classifyTask(entry('BROWSER', 'Starting browser')), null)
})

test('per-task summaries do not double-count per-item point updates', t => {
    const db = store(t)
    const id = db.begin()
    db.append(id, entry('READ-TO-EARN', 'Starting Read to Earn'))
    db.append(id, entry('READ-TO-EARN', 'Read article 1/2 | pointsGained=5 | currentBalance=105'))
    db.append(id, entry('READ-TO-EARN', 'Read article 2/2 | pointsGained=5 | currentBalance=110'))
    db.append(id, entry('READ-TO-EARN', 'Completed Read to Earn | pointsGained=10 | currentBalance=110'))
    db.finish(id, 0, summary)
    const result = db.detail(id)
    assert.equal(result.tasks.length, 1)
    assert.equal(result.tasks[0].points, 10)
    assert.equal(result.tasks[0].state, 'completed')
    assert.equal(result.run.points, 18)
    assert.equal(db.day().summary.points, 18)
})

test('an error followed by a processing-finished line remains partial', t => {
    const db = store(t)
    const id = db.begin()
    db.append(id, entry('PUNCHCARD', 'Error solving quest', { level: 'error' }))
    db.append(id, entry('PUNCHCARD', 'Finished processing quests'))
    db.finish(id, 0, summary)
    assert.equal(db.detail(id).tasks[0].state, 'partial')
    assert.equal(db.detail(id).run.state, 'partial')
    assert.equal(db.day().summary.attention, 1)
})

test('zero exit without completion evidence cannot mark unfinished tasks complete', t => {
    const db = store(t)
    const id = db.begin()
    db.append(id, entry('SEARCH-BING', 'Starting Bing searches'))
    db.finish(id, 0, { collected: 0, finished: false, accounts: [] })
    const result = db.detail(id)
    assert.equal(result.run.state, 'partial')
    assert.equal(result.tasks[0].state, 'incomplete')
    assert.equal(result.run.points, null)
    assert.equal(db.day().summary.points, null)
})

test('cancellation and stale heartbeats produce explicit unfinished states', t => {
    const db = store(t)
    const first = db.begin()
    db.append(first, entry('SEARCH-BING', 'Starting Bing searches'))
    db.finish(first, 143, {}, { cancelled: true })
    assert.equal(db.detail(first).tasks[0].state, 'cancelled')
    const second = db.begin()
    db.append(second, entry('DAILY-SET', 'Started solving "Daily Set" items'))
    db.db.prepare('UPDATE activity_runs SET updated_at=? WHERE id=?').run(Date.now() - 100000, second)
    db.day()
    assert.equal(db.detail(second).run.state, 'interrupted')
    assert.equal(db.detail(second).tasks[0].state, 'incomplete')
})

test('logs paginate without duplicates and raw-output retention preserves task summaries', t => {
    const db = store(t, { maxEvents: 200 })
    const id = db.begin()
    db.append(id, entry('DAILY-CHECK-IN', 'Completed Daily Check-In | pointsGained=5 | currentBalance=105'))
    for (let i = 0; i < 298; i++) db.append(id, entry('BROWSER', `line-${i}`))
    const first = db.logs(id)
    assert.equal(first.logs.length, 200)
    assert.ok(first.nextBefore)
    const second = db.logs(id, { before: first.nextBefore })
    assert.equal(second.logs.length, 99)
    assert.equal(new Set([...first.logs, ...second.logs].map(log => log.id)).size, 299)
    db.append(id, entry('BROWSER', 'trigger-retention'))
    assert.equal(db.logs(id).logs.length, 200)
    assert.equal(db.logs(id).nextBefore, null)
    assert.equal(db.detail(id).tasks[0].points, 5)
})

test('records survive reopening; old days are pruned with dependent logs', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-test-'))
    const file = path.join(dir, 'activity.db')
    t.after(() => {
        assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
        assert.ok(path.basename(dir).startsWith('activity-test-'))
        fs.rmSync(dir, { recursive: true, force: true })
    })
    let db = new ActivityStore(file)
    const old = db.begin(Date.now() - 40 * 86400000)
    db.append(old, entry('DAILY-SET', 'Finished processing items'))
    db.finish(old, 0, summary)
    const current = db.begin()
    db.append(current, entry('DAILY-CHECK-IN', 'Completed Daily Check-In | pointsGained=5 | currentBalance=105'))
    db.finish(current, 0, summary)
    db.close()
    db = new ActivityStore(file)
    assert.equal(db.detail(current).run.points, 18)
    assert.throws(() => db.detail(old), /未找到/)
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM activity_events WHERE run_id=?').get(old).n, 0)
    db.close()
})

test('tokens, passwords, cookie headers, and known secrets are hidden before storage', t => {
    const input = 'password="do not store" | Authorization: Bearer private-token | Cookie: session=abcdef | url=https://example.invalid/?code=secret-code&token=secret-token | my-known-secret'
    const clean = redactLog(input, ['my-known-secret'])
    for (const secret of ['do not store', 'private-token', 'abcdef', 'secret-code', 'secret-token', 'my-known-secret']) assert.ok(!clean.includes(secret))
    const db = store(t, { secrets: ['my-known-secret'] })
    const id = db.begin()
    db.append(id, entry('BROWSER', input))
    assert.equal(db.logs(id).logs[0].message, clean)
})

test('URL rewards sum distinct offers, deduplicate repeats and leave run totals unchanged', t => {
    const db = store(t)
    const id = db.begin()
    const reward = (offer, points, extra) => entry('URL-REWARD', `Completed UrlReward | offerId=${offer} | pointsGained=${points} | currentBalance=999`, extra)
    db.append(id, reward('offer-a', 5))
    db.append(id, reward('offer-b', 10))
    db.append(id, reward('offer-a', 5))
    db.append(id, reward('offer-zero', 0))
    db.append(id, entry('URL-REWARD', 'Starting UrlReward | offerId=offer-c'))
    assert.equal(db.detail(id).tasks[0].points, 15)
    db.append(id, reward('offer-a', 3, { platform: 'DESKTOP' }))
    db.append(id, reward('offer-a', 2, { account: 'second@example.invalid' }))
    db.append(id, entry('APP-REWARD', 'Finished AppReward | offerId=app | currentBalance=999'))
    db.finish(id, 0, summary)
    const tasks = db.detail(id).tasks
    assert.equal(tasks.find(task => task.account === account && task.platform === 'DESKTOP').points, 3)
    assert.equal(tasks.find(task => task.account !== account).points, 2)
    assert.equal(tasks.find(task => task.category === 'APP-REWARD').points, null)
    assert.equal(db.detail(id).run.points, 18)
    assert.equal(db.day().summary.points, 18)
    assert.equal(classifyTask(entry('URL-REWARD', 'Completed UrlReward | offerId=zero | pointsGained=0')).points, 0)
    assert.equal(classifyTask(entry('URL-REWARD', 'Completed UrlReward | offerId=unknown | currentBalance=999')).points, null)
    assert.equal(classifyTask(entry('URL-REWARD', 'Failed UrlReward | offerId=failed | pointsGained=5', { level: 'error' })).points, null)
})

test('existing URL reward records recover explicit points once, survive reopen and log pruning', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-upgrade-'))
    const file = path.join(dir, 'activity.db')
    t.after(() => {
        assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
        assert.ok(path.basename(dir).startsWith('activity-upgrade-'))
        fs.rmSync(dir, { recursive: true, force: true })
    })
    let db = new ActivityStore(file)
    const id = db.begin()
    const reward = offer => entry('URL-REWARD', `Completed UrlReward | offerId=${offer} | pointsGained=5 | currentBalance=999`)
    db.append(id, reward('first'))
    db.append(id, reward('second'))
    db.finish(id, 0, summary)
    const before = db.detail(id)
    // Recreate the schema/data shipped before this upgrade, with null task points.
    db.db.exec('DROP TABLE activity_reward_points; UPDATE activity_tasks SET points=NULL')
    db.close()
    db = new ActivityStore(file)
    assert.equal(db.detail(id).tasks[0].points, 10)
    assert.deepEqual(db.detail(id).run, before.run)
    assert.equal(db.detail(id).tasks[0].state, before.tasks[0].state)
    assert.equal(db.detail(id).tasks[0].updatedAt, before.tasks[0].updatedAt)
    assert.equal(db.logs(id).logs.length, 2)
    db.db.prepare('DELETE FROM activity_events WHERE run_id=?').run(id)
    db.close()
    db = new ActivityStore(file)
    db.append(id, reward('first'))
    assert.equal(db.detail(id).tasks[0].points, 10)
    db.append(id, reward('third'))
    assert.equal(db.detail(id).tasks[0].points, 15)
    db.prune(Date.now() + 40 * 86400000)
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM activity_reward_points').get().n, 0)
    db.close()
})

test('v5 ACTIVITY-RESULT events populate tasks, accumulate item points, and classify warnings without sticking in running', t => {
    const db = store(t)
    const id = db.begin()
    db.append(id, entry('DAILY-SET', 'Started solving "Daily Set" items | remaining=3', { platform: 'DESKTOP' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Daily set: "活动一" | completed | points earned: 10', { platform: 'DESKTOP' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Daily set: "活动二" | completed | points earned: 10', { platform: 'DESKTOP' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Daily set: "活动二" | completed | points earned: 10', { platform: 'DESKTOP' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Daily set: "活动三" | completed | points earned: 10', { platform: 'DESKTOP' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Desktop search quota | completed | points earned: unverified', { platform: 'DESKTOP', level: 'debug' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Read to Earn | already completed (skipped) | points earned: 0 | Already completed', { platform: 'MOBILE', level: 'debug' }))
    db.append(id, entry('ACTIVITY-RESULT', 'Streak protection | could not be enabled or verified | No streak protection days remain', { platform: 'DESKTOP', level: 'warn' }))
    db.append(id, entry('PUNCHCARD', '/earn unavailable - cannot list quests', { platform: 'DESKTOP', level: 'warn' }))
    db.finish(id, 0, summary)
    const tasks = db.detail(id).tasks
    const byCat = Object.fromEntries(tasks.map(task => [task.category, task]))
    assert.equal(byCat['DAILY-SET'].state, 'completed')
    assert.equal(byCat['DAILY-SET'].points, 30)
    assert.equal(byCat['SEARCH-BING'].state, 'completed')
    assert.equal(byCat['READ-TO-EARN'].state, 'already_done')
    assert.equal(byCat['ENABLE-STREAK-PROTECTION'].state, 'skipped')
    assert.equal(byCat['PUNCHCARD'].state, 'partial')
})

test('v5 cancelled/partial runs preserve earned points and live balance, and overview attention matches day summary', t => {
    const db = store(t)
    const cancelledId = db.begin()
    db.finish(cancelledId, 143, {
        collected: null, finished: true,
        accounts: [{ email: account, success: false, initialPoints: 2355, finalPoints: null, collectedPoints: null, pointsKnown: false, live: { balance: 2385, gained: 30 }, error: 'Run cancelled' }]
    }, { cancelled: true })
    const failedLoginId = db.begin()
    db.finish(failedLoginId, 0, {
        collected: null, finished: true,
        accounts: [{ email: 'second@example.invalid', success: false, initialPoints: null, finalPoints: null, collectedPoints: 0, pointsKnown: false, error: 'Login failed at SIGN_IN_METHOD_PICKER' }]
    })
    const cancelledDetail = db.detail(cancelledId)
    assert.equal(cancelledDetail.run.points, 30)
    assert.equal(cancelledDetail.run.accounts[0].finalPoints, 2385)
    assert.equal(cancelledDetail.run.accounts[0].collectedPoints, 30)
    const failedDetail = db.detail(failedLoginId)
    assert.equal(failedDetail.run.points, null)
    assert.equal(failedDetail.run.accounts[0].collectedPoints, null)
    const overview = db.overview()
    const day = db.day()
    assert.equal(overview.todayPoints, 30)
    assert.equal(overview.accounts.find(a => a.email === account).balance, 2385)
    assert.equal(overview.attention, (day.summary.attention || 0) + (day.summary.failedRuns || 0))
    assert.equal(overview.attention, 1)
})

test('v5 unified search pool quota-unavailable and punchcard metadata finish as completed while preserving real errors', t => {
    const db = store(t)
    const cleanRun = db.begin()
    db.append(cleanRun, entry('ACTIVITY-RESULT', 'Desktop search quota | completed | points earned: 90', { platform: 'DESKTOP', level: 'info' }))
    db.append(cleanRun, entry('ACTIVITY-RESULT', 'Mobile search quota | completion not confirmed | quota unavailable', { platform: 'MOBILE', level: 'warn' }))
    db.append(cleanRun, entry('ACTIVITY-RESULT', 'Punchcard | completion not confirmed | quest children unavailable', { platform: 'DESKTOP', level: 'warn' }))
    db.append(cleanRun, entry('ACTIVITY-RESULT', 'Punchcard child: "Xbox: Play 3 games" | completion not confirmed | server acknowledged', { platform: 'DESKTOP', level: 'warn' }))
    db.finish(cleanRun, 0, {
        collected: 155,
        finished: true,
        accounts: [{
            email: account,
            success: false,
            initialPoints: 1000,
            finalPoints: 1155,
            collectedPoints: 155,
            level: 2,
            lifetimeEarn: 3630,
            streakProtection: { enabled: false, remainingDays: 0, streakCounter: 8 },
            error: 'Mobile search quota: quota unavailable; Punchcard: quest children unavailable; Punchcard child: "Xbox: Play 3 games": server acknowledged'
        }]
    })

    const cleanDetail = db.detail(cleanRun)
    assert.equal(cleanDetail.run.state, 'completed')
    assert.equal(cleanDetail.run.accounts[0].success, true)
    assert.equal(cleanDetail.run.accounts[0].error, null)
    assert.equal(cleanDetail.run.accounts[0].level, '2')
    assert.equal(cleanDetail.run.accounts[0].streakCounter, 8)
    assert.equal(cleanDetail.run.accounts[0].streakProtectionDays, 0)
    assert.equal(db.day().summary.attention, 0)
    assert.equal(db.overview().attention, 0)

    const mixedRun = db.begin()
    db.append(mixedRun, entry('ACTIVITY-RESULT', 'Search | failed | Bing request left the authenticated Bing session', { platform: 'DESKTOP', level: 'error' }))
    db.finish(mixedRun, 0, {
        collected: 0,
        finished: true,
        accounts: [{
            email: account,
            success: false,
            initialPoints: 1155,
            finalPoints: 1155,
            collectedPoints: 0,
            error: 'Mobile search quota: quota unavailable; Search: Bing request left the authenticated Bing session; Mobile search quota: quota unavailable'
        }]
    })

    const mixedDetail = db.detail(mixedRun)
    assert.equal(mixedDetail.run.state, 'partial')
    assert.equal(mixedDetail.run.accounts[0].success, false)
    assert.equal(mixedDetail.run.accounts[0].error, 'Search: Bing request left the authenticated Bing session')

    // Prior failed/partial task state in the same category must not be overwritten by later benign skipped/processed events,
    // and Desktop search quota unavailable is NOT treated as benign
    const priorErrRun = db.begin()
    db.append(priorErrRun, entry('ACTIVITY-RESULT', 'Punchcard | failed | Unexpected error', { platform: 'DESKTOP', level: 'error' }))
    db.append(priorErrRun, entry('ACTIVITY-RESULT', 'Punchcard | completion not confirmed | quest children unavailable', { platform: 'DESKTOP', level: 'warn' }))
    db.append(priorErrRun, entry('ACTIVITY-RESULT', 'Desktop search quota | completion not confirmed | quota unavailable', { platform: 'DESKTOP', level: 'warn' }))
    db.finish(priorErrRun, 0, summary)
    const priorTasks = Object.fromEntries(db.detail(priorErrRun).tasks.map(item => [item.category, item]))
    assert.equal(priorTasks.PUNCHCARD.state, 'partial')
    assert.equal(priorTasks['SEARCH-BING'].state, 'partial')
    assert.equal(db.detail(priorErrRun).run.state, 'partial')
})

test('reopening database upgrades historical false partial quota runs and recovers account profiles from REACT-PARSE events', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-quota-upgrade-'))
    const file = path.join(dir, 'activity.db')
    t.after(() => {
        assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
        assert.ok(path.basename(dir).startsWith('activity-quota-upgrade-'))
        fs.rmSync(dir, { recursive: true, force: true })
    })

    let db = new ActivityStore(file)
    const benignId = db.begin()
    const realFailId = db.begin()
    const now = Date.now()
    db.db.prepare('INSERT INTO activity_tasks(run_id,account,platform,category,label,state,started_at,updated_at,points,errors,message) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(benignId, account, 'DESKTOP', 'SEARCH-BING', 'Bing 搜索', 'completed', now, now, 90, 0, 'Desktop search quota | completed | points earned: 90')
    db.db.prepare('INSERT INTO activity_tasks(run_id,account,platform,category,label,state,started_at,updated_at,points,errors,message) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(benignId, account, 'MOBILE', 'SEARCH-BING', 'Bing 搜索', 'partial', now, now, null, 0, 'Mobile search quota | completion not confirmed | quota unavailable')
    db.db.prepare('UPDATE activity_runs SET ended_at=?, state=?, exit_code=?, points=?, snapshot=? WHERE id=?').run(
        now,
        'partial',
        0,
        155,
        JSON.stringify({
            collected: 155,
            finished: true,
            currentAccount: null,
            accounts: [{ email: account, success: false, initialPoints: 500, finalPoints: 655, collectedPoints: 155, error: 'Mobile search quota: quota unavailable; Punchcard: quest children unavailable' }]
        }),
        benignId
    )
    db.append(benignId, entry('REACT-PARSE', `Snapshot complete | offers=23 | reportable=14 | streaks=3 | streakProtectionEnabled=true | streakProtectionRemainingDays=11 | streakCounter=14 | level=Level 2 | account=${account}`, { platform: 'DESKTOP' }))
    db.append(benignId, entry('ACCOUNT-INFO', 'Account information observed | level=2 | pointsProgress=710 | pointsRemaining=40 | lifetimeEarn=18420', { platform: 'DESKTOP' }))

    db.db.prepare('UPDATE activity_runs SET ended_at=?, state=?, exit_code=?, points=?, snapshot=? WHERE id=?').run(
        now,
        'partial',
        0,
        0,
        JSON.stringify({
            collected: 0,
            finished: true,
            currentAccount: null,
            accounts: [{ email: 'other@example.invalid', success: false, initialPoints: 200, finalPoints: 200, collectedPoints: 0, error: 'Mobile search quota: quota unavailable; Login failed at SIGN_IN' }]
        }),
        realFailId
    )
    db.close()

    db = new ActivityStore(file)
    const upgraded = db.detail(benignId)
    assert.equal(upgraded.run.state, 'completed')
    assert.equal(upgraded.run.accounts[0].success, true)
    assert.equal(upgraded.run.accounts[0].error, null)
    assert.equal(upgraded.tasks.find(item => item.platform === 'MOBILE').state, 'skipped')

    const stillPartial = db.detail(realFailId)
    assert.equal(stillPartial.run.state, 'partial')
    assert.equal(stillPartial.run.accounts[0].success, false)
    assert.equal(stillPartial.run.accounts[0].error, 'Login failed at SIGN_IN')

    const profile = db.overview().accounts.find(item => item.email === account)?.profile
    assert.deepEqual(profile, {
        email: account,
        level: '2',
        lifetimeEarn: 18420,
        streakCounter: 14,
        streakProtectionEnabled: true,
        streakProtectionDays: 11
    })
    db.close()
})
