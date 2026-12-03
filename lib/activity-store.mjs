import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const TASKS = {
    'DAILY-SET': '每日任务', 'MORE-PROMOTIONS': '更多活动', 'APP-PROMOTIONS': '应用活动',
    'DAILY-CHECK-IN': '每日签到', 'READ-TO-EARN': '阅读赚积分', 'SEARCH-BING': 'Bing 搜索',
    'SEARCH-BONUS': '额外搜索', PUNCHCARD: '集章任务', 'PUNCHCARD-BROWSER': '集章任务',
    'CLAIM-BONUS-POINTS': '奖励积分', 'CLAIM-BONUS-POINTS-BROWSER': '奖励积分',
    'CLAIM-REWARD': '领取奖励', 'URL-REWARD': '浏览任务', 'URL-REWARD-BROWSER': '浏览任务',
    'URL-REWARD-API': '浏览任务', 'SEARCH-ON-BING': '主题搜索', 'SEARCH-ON-BING-SEARCH': '主题搜索',
    'VISUAL-SEARCH': '图片搜索', 'APP-REWARD': '应用奖励', 'EDGE-BROWSING': 'Edge 浏览',
    'ENABLE-STREAK-PROTECTION': '连续签到保护'
}
const POINT_SUMMARIES = new Set(['SEARCH-BING', 'SEARCH-BONUS', 'READ-TO-EARN', 'DAILY-CHECK-IN', 'CLAIM-BONUS-POINTS', 'VISUAL-SEARCH'])
const URL_REWARD_TITLES = new Set(['URL-REWARD', 'URL-REWARD-BROWSER', 'URL-REWARD-API'])
const ITEM_REWARD_CATEGORIES = new Set(['DAILY-SET', 'MORE-PROMOTIONS', 'APP-PROMOTIONS', 'URL-REWARD', 'URL-REWARD-BROWSER', 'URL-REWARD-API', 'PUNCHCARD'])
const DAY_MS = 86400000

const ACTIVITY_CATEGORY_PATTERNS = [
    [/daily[- ]set/i, 'DAILY-SET'],
    [/more[- ]promotions?/i, 'MORE-PROMOTIONS'],
    [/app[- ]promotions?/i, 'APP-PROMOTIONS'],
    [/daily[- ]check[- ]?in/i, 'DAILY-CHECK-IN'],
    [/read[- ]to[- ]earn/i, 'READ-TO-EARN'],
    [/bonus[- ]search/i, 'SEARCH-BONUS'],
    [/search[- ]on[- ]bing/i, 'SEARCH-ON-BING'],
    [/visual[- ]search/i, 'VISUAL-SEARCH'],
    [/(?:desktop|mobile|bing)[- ]search|search[- ]quota|^search$/i, 'SEARCH-BING'],
    [/punchcard/i, 'PUNCHCARD'],
    [/bonus[- ]point|claim[- ]bonus/i, 'CLAIM-BONUS-POINTS'],
    [/claim[- ]reward/i, 'CLAIM-REWARD'],
    [/url[- ]?reward/i, 'URL-REWARD'],
    [/app[- ]?reward/i, 'APP-REWARD'],
    [/edge[- ]browsing/i, 'EDGE-BROWSING'],
    [/streak[- ]protection/i, 'ENABLE-STREAK-PROTECTION']
]

function resolveActivityCategory(raw) {
    const text = String(raw || '').trim()
    if (!text) return null
    for (const [pattern, category] of ACTIVITY_CATEGORY_PATTERNS) {
        if (pattern.test(text)) return category
    }
    return null
}

const BENIGN_ACCOUNT_ERRORS = [
    /^Mobile search quota:\s*quota unavailable$/i,
    /^Punchcard(?::\s*[^;]+)?:\s*quest children unavailable$/i,
    /^Punchcard child(?::\s*[^;]+)?:\s*server acknowledged$/i
]

function normalizeLevel(raw) {
    if (raw == null) return null
    const cleaned = String(raw).trim().replace(/^level\s*/i, '').trim()
    if (!cleaned || /^(?:null|undefined|none|unknown|n\/a)$/i.test(cleaned)) return null
    return cleaned.slice(0, 20)
}

function filterAccountError(rawError, secrets) {
    const raw = String(rawError ?? '').trim()
    if (!raw) return { error: null, onlyBenign: false }
    const parts = raw.split(/;\s*/).map(item => item.trim()).filter(Boolean)
    if (!parts.length) return { error: null, onlyBenign: false }
    const kept = []
    for (const part of parts) {
        if (BENIGN_ACCOUNT_ERRORS.some(pattern => pattern.test(part))) continue
        if (!kept.includes(part)) kept.push(part)
    }
    return {
        error: kept.length ? redactLog(kept.join('; '), secrets) : null,
        onlyBenign: kept.length === 0
    }
}

function classifyActivityResult(entry, message) {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : null
    const parts = message.split(' | ').map(part => part.trim())
    const head = parts[0] || ''
    const headBase = head.includes(':') ? head.slice(0, head.indexOf(':')).trim() : head
    const activitySlug = String(data?.activity || '').toLowerCase()

    const key = resolveActivityCategory(data?.activity) || resolveActivityCategory(headBase) || resolveActivityCategory(head)
    if (!key || !TASKS[key]) return null

    const verdict = (parts[1] || '').toLowerCase()
    const tail = parts.slice(2).join(' | ').toLowerCase()
    const detailText = `${verdict} ${tail}`
    const isMobileQuotaUnavailable =
        (activitySlug === 'mobile-search-quota' || /^mobile search quota$/i.test(headBase)) &&
        /\bquota unavailable\b/i.test(detailText)
    const isBenignPunchcardSkip = key === 'PUNCHCARD' && /\bquest children unavailable\b/i.test(detailText)
    const isBenignPunchcardAck = key === 'PUNCHCARD' && /\bserver acknowledged\b/i.test(detailText)

    let status = null
    if (entry.level === 'error' || data?.outcome === 'failed' || /\bfailed\b|\berror\b/i.test(verdict)) status = 'failed'
    else if (/already (?:been )?(?:completed|complete|enabled|done)/i.test(detailText)) status = 'already_done'
    else if (
        data?.category === 'not-applicable' ||
        data?.outcome === 'skipped' ||
        isMobileQuotaUnavailable ||
        isBenignPunchcardSkip ||
        /\bskipped\b|not available|no (?:streak )?protection days remain/i.test(detailText)
    ) status = 'skipped'
    else if (isBenignPunchcardAck) status = 'processed'
    else if (
        data?.outcome === 'unconfirmed' ||
        data?.category === 'incomplete' ||
        data?.category === 'unavailable' ||
        /not confirmed|could not be|unavailable/i.test(verdict)
    ) status = 'partial'
    else if (
        data?.outcome === 'confirmed' ||
        data?.category === 'completed' ||
        /\bcompleted\b|\benabled\b|\bcredited\b|\bclaimed\b/i.test(verdict)
    ) status = 'completed'

    let points = Number.isFinite(data?.pointsGained) ? data.pointsGained : NaN
    if (!Number.isFinite(points)) {
        const match = /(?:^| \| )(?:points earned:\s*|pointsGained=)(-?\d+)(?: \| |$)/i.exec(message)
        if (match) points = Number(match[1])
    }
    const validPoints = status === 'completed' || status === 'already_done' || status === 'partial'
    const normalizedPoints = validPoints && Number.isFinite(points) ? points : null
    const rawItem = data?.offerId || data?.operationId || data?.title || (head.includes(':') ? head.slice(head.indexOf(':') + 1).trim() : null)
    const itemKey = ITEM_REWARD_CATEGORIES.has(key) && status === 'completed' && rawItem ? String(rawItem).slice(0, 200) : null
    return { key, label: TASKS[key], status, points: normalizedPoints, itemKey }
}

export function activityFile(configFile) {
    return process.env.PANEL_ACTIVITY_DB ? path.resolve(process.env.PANEL_ACTIVITY_DB) : path.join(path.dirname(configFile), 'activity.db')
}

export function dayAt(timestamp, timezone = 'Asia/Shanghai') {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(timestamp))
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
    return `${values.year}-${values.month}-${values.day}`
}

export function validDay(day) {
    return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day
}

export function redactLog(value, secrets = []) {
    let text = String(value ?? '').replace(/\u001b\[[0-9;]*m/g, '')
    for (const secret of secrets) if (String(secret).length >= 4) text = text.split(String(secret)).join('[已隐藏]')
    return text
        .replace(/\b(authorization|cookie)['"]?\s*[:=]\s*[^|\r\n]+/gi, '$1=[已隐藏]')
        .replace(/\b(password|passwd|totpSecret|access_token|refresh_token|id_token)['"]?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s|]+)/gi, '$1=[已隐藏]')
        .replace(/([?&](?:token|code|key|secret|access_token|refresh_token|id_token)=)[^\s&#]+/gi, '$1[已隐藏]')
        .slice(0, 8000)
}

export function classifyTask(entry) {
    const title = entry.title
    const message = String(entry.message || '')
    if (title === 'ACTIVITY-RESULT') return classifyActivityResult(entry, message)
    if (!TASKS[title]) return null
    let status = null
    if (entry.level === 'error' || /^Failed\b|^Error\b|^Background .*failed|^Unexpected .*failure/i.test(message)) status = 'failed'
    else if (/already (?:been )?complete|already complete|already enabled/i.test(message)) status = 'already_done'
    else if (/^Skipping\b|^Skip\b|^No actionable|^Nothing claimed|^No protection days|\bskipping\b|not available for this account/i.test(message)) status = 'skipped'
    else if (/^Finished background/.test(message) && /serverComplete=false/.test(message)) status = 'partial'
    else if (entry.level === 'warn' && /unavailable|cannot list|could not/i.test(message)) status = 'partial'
    else if (/^Completed\b|^Daily Check-In completed|^Daily visual search (?:done|registered)|search quota complete|^Reward claimed|^Quest .* COMPLETE\b|^UrlReward credited|^SearchOnBing activity completed|^Enabled \|/i.test(message)) status = 'completed'
    else if (/^Finished processing|^Finished background|^Claim control processed|^Quest processed/i.test(message)) status = 'processed'
    else if (/^Starting\b|^Started\b|^Solving\b/.test(message)) status = 'running'
    const itemKey = URL_REWARD_TITLES.has(title) && status === 'completed'
        ? /(?:^| \| )offerId=([^|\s]+)(?: \| |$)/.exec(message)?.[1] : null
    const points = (POINT_SUMMARIES.has(title) || itemKey) && /^(Completed\b|Daily Check-In completed|Daily visual search (?:done|registered)|Nothing claimed|UrlReward credited)/.test(message)
        ? Number(/(?:^| \| )pointsGained=(-?\d+)(?: \| |$)/.exec(message)?.[1] ?? NaN) : NaN
    return { key: title, label: TASKS[title], status, points: Number.isFinite(points) ? points : null, itemKey }
}

function publicSnapshot(snapshot, secrets) {
    const accounts = (snapshot?.accounts || []).map(account => {
        const finalPoints = Number.isFinite(account.finalPoints)
            ? account.finalPoints
            : Number.isFinite(account.live?.balance)
              ? account.live.balance
              : null
        const initialPoints = Number.isFinite(account.initialPoints) ? account.initialPoints : null
        const liveGained = Number.isFinite(account.live?.gained) ? account.live.gained : null
        let collectedPoints = Number.isFinite(account.collectedPoints) ? account.collectedPoints : null
        if (collectedPoints == null && liveGained != null && (account.pointsKnown !== false || liveGained > 0 || (finalPoints != null && initialPoints != null))) {
            collectedPoints = liveGained
        }
        if (collectedPoints == null && finalPoints != null && initialPoints != null && finalPoints >= initialPoints) {
            collectedPoints = finalPoints - initialPoints
        }
        if (collectedPoints === 0 && account.success === false && initialPoints == null && finalPoints == null && !(liveGained > 0)) {
            collectedPoints = null
        }
        const cleaned = filterAccountError(account.error, secrets)
        const hasCompletedEvidence = finalPoints != null || collectedPoints != null
        const success = account.success === false && cleaned.onlyBenign && hasCompletedEvidence
            ? true
            : account.success ?? null
        const level = normalizeLevel(account.level)
        const lifetimeEarn = Number.isFinite(account.lifetimeEarn) ? account.lifetimeEarn : null
        const streakCounter = Number.isFinite(account.streakProtection?.streakCounter)
            ? account.streakProtection.streakCounter
            : Number.isFinite(account.streakCounter)
              ? account.streakCounter
              : null
        const streakProtectionEnabled = typeof account.streakProtection?.enabled === 'boolean'
            ? account.streakProtection.enabled
            : typeof account.streakProtectionEnabled === 'boolean'
              ? account.streakProtectionEnabled
              : null
        const streakProtectionDays = Number.isFinite(account.streakProtection?.remainingDays)
            ? account.streakProtection.remainingDays
            : Number.isFinite(account.streakProtectionDays)
              ? account.streakProtectionDays
              : null
        return {
            email: account.email,
            success,
            initialPoints,
            finalPoints,
            collectedPoints,
            level,
            lifetimeEarn,
            streakCounter,
            streakProtectionEnabled,
            streakProtectionDays,
            error: cleaned.error
        }
    })
    let collected = Number.isFinite(snapshot?.collected) ? snapshot.collected : null
    if (collected == null && accounts.length) {
        const reported = accounts.filter(account => Number.isFinite(account.collectedPoints))
        if (reported.some(account => account.collectedPoints > 0 || account.success === true)) {
            collected = reported.reduce((sum, account) => sum + account.collectedPoints, 0)
        }
    }
    return {
        collected,
        finished: Boolean(snapshot?.finished),
        currentAccount: snapshot?.live?.currentAccount || null,
        accounts
    }
}

export class ActivityStore {
    constructor(file, { timezone = process.env.TZ || 'Asia/Shanghai', secrets = [], maxEvents = 20000 } = {}) {
        this.timezone = timezone
        dayAt(Date.now(), timezone)
        this.secrets = secrets
        this.maxEvents = maxEvents
        this.writes = 0
        this.prunedDay = ''
        if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
        this.db = new DatabaseSync(file)
        if (file !== ':memory:') { try { fs.chmodSync(file, 0o600) } catch {} }
        this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            PRAGMA foreign_keys=ON; PRAGMA cache_size=-1024; PRAGMA journal_size_limit=4194304;
            CREATE TABLE IF NOT EXISTS activity_runs (
                id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
                state TEXT NOT NULL, exit_code INTEGER, points INTEGER, snapshot TEXT NOT NULL DEFAULT '{}',
                last_event_id INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS activity_runs_day ON activity_runs(day, started_at);
            CREATE TABLE IF NOT EXISTS activity_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES activity_runs(id) ON DELETE CASCADE,
                at INTEGER NOT NULL, account TEXT NOT NULL, platform TEXT NOT NULL, level TEXT NOT NULL,
                title TEXT NOT NULL, message TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS activity_events_run ON activity_events(run_id, id);
            CREATE INDEX IF NOT EXISTS activity_events_title ON activity_events(title, id);
            CREATE TABLE IF NOT EXISTS activity_tasks (
                run_id TEXT NOT NULL REFERENCES activity_runs(id) ON DELETE CASCADE,
                account TEXT NOT NULL, platform TEXT NOT NULL, category TEXT NOT NULL, label TEXT NOT NULL,
                state TEXT NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                points INTEGER, errors INTEGER NOT NULL DEFAULT 0, message TEXT NOT NULL,
                PRIMARY KEY(run_id, account, platform, category));`)
        this.upgradeRewardPoints()
        this.upgradeBenignQuotaRuns()
    }

    upgradeBenignQuotaRuns() {
        const benignTasks = this.db.prepare(`SELECT run_id, account, platform, category, points, message FROM activity_tasks
            WHERE state='partial' AND errors=0 AND (
                (category='SEARCH-BING' AND platform='MOBILE' AND message LIKE 'Mobile search quota%quota unavailable%') OR
                (category='PUNCHCARD' AND (message LIKE '%quest children unavailable%' OR message LIKE '%server acknowledged%'))
            )`).all()
        const snapshotRuns = this.db.prepare(`SELECT id FROM activity_runs
            WHERE snapshot LIKE '%Mobile search quota:%quota unavailable%' OR
                  snapshot LIKE '%Punchcard%quest children unavailable%' OR
                  snapshot LIKE '%Punchcard child%server acknowledged%'`).all()
        if (!benignTasks.length && !snapshotRuns.length) return

        const selectEvents = this.db.prepare('SELECT title, level, message FROM activity_events WHERE run_id=? AND account=? AND platform=? ORDER BY id')
        const taskUpdates = []
        for (const row of benignTasks) {
            const retained = selectEvents.all(row.run_id, row.account, row.platform)
            let derivedState = null
            if (retained.length) {
                let errors = 0
                for (const ev of retained) {
                    const t = classifyTask(ev)
                    if (!t || t.key !== row.category) continue
                    if (t.status === 'failed') errors++
                    let next = t.status || derivedState || 'running'
                    if (derivedState === 'completed' && ['already_done', 'skipped', 'processed'].includes(next)) next = 'completed'
                    if (derivedState === 'partial' && ['already_done', 'skipped', 'processed'].includes(next)) next = 'partial'
                    if (errors && ['completed', 'processed', 'skipped', 'already_done'].includes(next)) next = 'partial'
                    derivedState = next
                }
            }
            const nextState = derivedState || (row.points != null && row.points > 0
                ? 'completed'
                : /server acknowledged/i.test(row.message)
                  ? 'processed'
                  : 'skipped')
            if (nextState !== 'partial') taskUpdates.push({ ...row, nextState })
        }

        const runIds = new Set([...taskUpdates.map(row => row.run_id), ...snapshotRuns.map(row => row.id)])
        if (!taskUpdates.length && !runIds.size) return

        this.db.exec('BEGIN IMMEDIATE')
        try {
            const updateTask = this.db.prepare('UPDATE activity_tasks SET state=? WHERE run_id=? AND account=? AND platform=? AND category=?')
            for (const row of taskUpdates) {
                updateTask.run(row.nextState, row.run_id, row.account, row.platform, row.category)
            }

            const getRun = this.db.prepare('SELECT id, state, exit_code, points, snapshot FROM activity_runs WHERE id=?')
            const countIssues = this.db.prepare("SELECT count(*) AS n FROM activity_tasks WHERE run_id=? AND state IN ('running','failed','partial','incomplete')")
            const updateRun = this.db.prepare('UPDATE activity_runs SET state=?, points=?, snapshot=? WHERE id=?')
            for (const runId of runIds) {
                const row = getRun.get(runId)
                if (!row) continue
                let snap
                try { snap = JSON.parse(row.snapshot) } catch { continue }
                const accounts = (snap?.accounts || []).map(acc => {
                    const cleaned = filterAccountError(acc?.error, this.secrets)
                    const hasEvidence = acc?.finalPoints != null || acc?.collectedPoints != null
                    const nextSuccess = acc?.success === false && cleaned.onlyBenign && hasEvidence ? true : acc?.success ?? null
                    return { ...acc, success: nextSuccess, error: cleaned.error }
                })
                let nextCollected = snap?.collected ?? null
                if (nextCollected == null && accounts.length) {
                    const reported = accounts.filter(a => Number.isFinite(a.collectedPoints))
                    if (reported.some(a => a.collectedPoints > 0 || a.success === true)) {
                        nextCollected = reported.reduce((sum, a) => sum + a.collectedPoints, 0)
                    }
                }
                const nextSnap = { ...snap, collected: nextCollected, accounts }
                const nextSnapJson = JSON.stringify(nextSnap)
                let nextState = row.state
                if (row.state === 'partial' && row.exit_code === 0 && nextSnap.finished && accounts.length > 0 && accounts.every(a => a.success === true)) {
                    if (countIssues.get(row.id).n === 0) nextState = 'completed'
                }
                const nextPoints = row.points ?? (accounts.length ? nextCollected : null)
                if (nextState !== row.state || nextPoints !== row.points || nextSnapJson !== row.snapshot) {
                    updateRun.run(nextState, nextPoints, nextSnapJson, row.id)
                }
            }
            this.db.exec('COMMIT')
        } catch (error) {
            this.db.exec('ROLLBACK')
            throw error
        }
    }

    // Item rewards are not task-wide summaries. Keep their identities separately
    // so a second offer adds points, but a repeated completion log does not.
    recordRewardPoints(id, account, platform, task) {
        this.db.prepare(`INSERT INTO activity_reward_points(run_id,account,platform,category,item_key,points)
            VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,account,platform,category,item_key)
            DO UPDATE SET points=excluded.points`).run(id, account, platform, task.key, task.itemKey, task.points)
        return this.db.prepare('SELECT sum(points) AS points FROM activity_reward_points WHERE run_id=? AND account=? AND platform=? AND category=?')
            .get(id, account, platform, task.key).points
    }

    upgradeRewardPoints() {
        if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='activity_reward_points'").get()) return
        this.db.exec('BEGIN IMMEDIATE')
        try {
            this.db.exec(`CREATE TABLE IF NOT EXISTS activity_reward_points (
                run_id TEXT NOT NULL REFERENCES activity_runs(id) ON DELETE CASCADE,
                account TEXT NOT NULL, platform TEXT NOT NULL, category TEXT NOT NULL,
                item_key TEXT NOT NULL, points INTEGER NOT NULL,
                PRIMARY KEY(run_id,account,platform,category,item_key));`)
            // Existing deployments keep their run totals and timestamps. Only
            // recover explicit item rewards from retained, already-redacted logs.
            const rows = this.db.prepare("SELECT * FROM activity_tasks WHERE category='URL-REWARD'").all()
            const events = this.db.prepare("SELECT title,level,message FROM activity_events WHERE run_id=? AND account=? AND platform=? AND title='URL-REWARD' ORDER BY id")
            const update = this.db.prepare("UPDATE activity_tasks SET points=? WHERE run_id=? AND account=? AND platform=? AND category='URL-REWARD'")
            for (const row of rows) {
                let points = null
                const evidence = events.all(row.run_id, row.account, row.platform)
                // The task row can outlive its raw log after retention pruning.
                evidence.push({ title: row.category, level: 'info', message: row.message })
                for (const entry of evidence) {
                    const task = classifyTask(entry)
                    if (task?.itemKey && task.points != null) points = this.recordRewardPoints(row.run_id, row.account, row.platform, task)
                }
                if (points != null) update.run(points, row.run_id, row.account, row.platform)
            }
            this.db.exec('COMMIT')
        } catch (error) { this.db.exec('ROLLBACK'); throw error }
    }

    begin(now = Date.now()) {
        this.prune(now)
        const id = randomUUID()
        this.db.prepare('INSERT INTO activity_runs(id,day,started_at,state,updated_at) VALUES(?,?,?,?,?)')
            .run(id, dayAt(now, this.timezone), now, 'running', now)
        return id
    }

    append(id, entry, snapshot = null, now = Date.now()) {
        const account = String(entry.account || entry.user || '')
        const platform = ['MAIN', 'MOBILE', 'DESKTOP'].includes(entry.platform) ? entry.platform : 'MAIN'
        const level = ['debug', 'info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info'
        const message = redactLog(entry.message, this.secrets)
        const title = String(entry.title || '').slice(0, 100)
        const task = classifyTask({ ...entry, message })
        this.db.exec('BEGIN IMMEDIATE')
        try {
            const result = this.db.prepare('INSERT INTO activity_events(run_id,at,account,platform,level,title,message) VALUES(?,?,?,?,?,?,?)')
                .run(id, now, account, platform, level, title, message)
            this.db.prepare('UPDATE activity_runs SET last_event_id=?,updated_at=? WHERE id=?').run(Number(result.lastInsertRowid), now, id)
            if (task) {
                const old = this.db.prepare('SELECT * FROM activity_tasks WHERE run_id=? AND account=? AND platform=? AND category=?').get(id, account, platform, task.key)
                const errors = (old?.errors || 0) + (task.status === 'failed' ? 1 : 0)
                let state = task.status || old?.state || 'running'
                if (old?.state === 'completed' && ['already_done', 'skipped', 'processed'].includes(state)) state = 'completed'
                if (old?.state === 'partial' && ['already_done', 'skipped', 'processed'].includes(state)) state = 'partial'
                if (errors && ['completed', 'processed', 'skipped', 'already_done'].includes(state)) state = 'partial'
                const points = task.itemKey && task.points != null ? this.recordRewardPoints(id, account, platform, task) : task.points ?? old?.points ?? null
                this.db.prepare(`INSERT INTO activity_tasks(run_id,account,platform,category,label,state,started_at,updated_at,points,errors,message)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,account,platform,category) DO UPDATE SET
                    state=excluded.state,updated_at=excluded.updated_at,points=excluded.points,errors=excluded.errors,message=excluded.message`)
                    .run(id, account, platform, task.key, task.label, state, old?.started_at ?? now, now, points, errors, message)
            }
            if (snapshot) {
                const safe = publicSnapshot(snapshot, this.secrets)
                const points = safe.accounts.length || snapshot.totals ? safe.collected : null
                this.db.prepare('UPDATE activity_runs SET points=?,snapshot=? WHERE id=?').run(points, JSON.stringify(safe), id)
            }
            this.db.exec('COMMIT')
        } catch (error) { this.db.exec('ROLLBACK'); throw error }
        if (++this.writes % 100 === 0) this.db.prepare('DELETE FROM activity_events WHERE run_id=? AND id NOT IN (SELECT id FROM activity_events WHERE run_id=? ORDER BY id DESC LIMIT ?)').run(id, id, this.maxEvents)
    }

    touch(id) { this.db.prepare("UPDATE activity_runs SET updated_at=? WHERE id=? AND state='running'").run(Date.now(), id) }

    finish(id, code, snapshot, { cancelled = false, now = Date.now() } = {}) {
        const safe = publicSnapshot(snapshot, this.secrets)
        const issues = this.db.prepare("SELECT count(*) AS n FROM activity_tasks WHERE run_id=? AND state IN ('running','failed','partial','incomplete')").get(id).n
        const state = cancelled ? 'cancelled' : code !== 0 ? 'failed'
            : !safe.finished || issues || safe.accounts.some(account => account.success !== true) ? 'partial' : 'completed'
        this.db.prepare('UPDATE activity_runs SET ended_at=?,updated_at=?,state=?,exit_code=?,points=?,snapshot=? WHERE id=?')
            .run(now, now, state, code, safe.accounts.length || snapshot?.totals ? safe.collected : null, JSON.stringify(safe), id)
        this.db.prepare("UPDATE activity_tasks SET state=?,updated_at=? WHERE run_id=? AND state='running'")
            .run(cancelled ? 'cancelled' : 'incomplete', now, id)
    }

    interruptRunning() {
        const now = Date.now()
        this.db.prepare("UPDATE activity_tasks SET state='incomplete',updated_at=? WHERE run_id IN (SELECT id FROM activity_runs WHERE state='running') AND state='running'").run(now)
        this.db.prepare("UPDATE activity_runs SET state='interrupted',ended_at=?,updated_at=? WHERE state='running'").run(now, now)
    }

    expireStale() {
        const now = Date.now()
        const cutoff = now - 90000
        this.db.prepare("UPDATE activity_tasks SET state='incomplete',updated_at=? WHERE run_id IN (SELECT id FROM activity_runs WHERE state='running' AND updated_at<?) AND state='running'").run(now, cutoff)
        this.db.prepare("UPDATE activity_runs SET state='interrupted',ended_at=?,updated_at=? WHERE state='running' AND updated_at<?").run(now, now, cutoff)
    }

    prune(now = Date.now()) {
        this.db.prepare('DELETE FROM activity_runs WHERE day < ?').run(dayAt(now - 29 * DAY_MS, this.timezone))
        this.prunedDay = dayAt(now, this.timezone)
    }

    runView(row) {
        if (!row) return null
        return { id: row.id, day: row.day, startedAt: row.started_at, endedAt: row.ended_at,
            state: row.state, exitCode: row.exit_code, points: row.points, updatedAt: row.updated_at,
            revision: row.last_event_id, ...JSON.parse(row.snapshot) }
    }

    day(day = dayAt(Date.now(), this.timezone)) {
        if (!validDay(day)) throw Object.assign(new Error('日期格式不正确'), { status: 422 })
        if (this.prunedDay !== dayAt(Date.now(), this.timezone)) this.prune()
        this.expireStale()
        const totals = this.db.prepare(`SELECT count(*) AS runs, sum(points) AS points, count(points) AS reportedRuns,
            sum(CASE WHEN state='running' THEN 1 ELSE 0 END) AS running,
            sum(CASE WHEN state IN ('failed','partial','interrupted') AND NOT EXISTS
                (SELECT 1 FROM activity_tasks t WHERE t.run_id=activity_runs.id AND t.state IN ('failed','partial','incomplete'))
                THEN 1 ELSE 0 END) AS failedRuns FROM activity_runs WHERE day=?`).get(day)
        const tasks = this.db.prepare(`SELECT count(*) AS tasks,
            sum(CASE WHEN t.state IN ('failed','partial','incomplete') THEN 1 ELSE 0 END) AS attention,
            sum(CASE WHEN t.state IN ('skipped','already_done') THEN 1 ELSE 0 END) AS skipped
            FROM activity_tasks t JOIN activity_runs r ON r.id=t.run_id WHERE r.day=?`).get(day)
        return { day, today: dayAt(Date.now(), this.timezone), timezone: this.timezone, retentionDays: 30,
            summary: { ...totals, ...tasks },
            runs: this.db.prepare('SELECT * FROM activity_runs WHERE day=? ORDER BY started_at DESC LIMIT 100').all(day).map(row => this.runView(row)) }
    }

    latest() {
        this.expireStale()
        const row = this.db.prepare('SELECT id FROM activity_runs ORDER BY started_at DESC LIMIT 1').get()
        return row ? this.detail(row.id) : null
    }

    accountProfiles() {
        const profiles = new Map()
        const ensure = email => {
            const key = String(email || '').trim().toLowerCase()
            if (!key || !key.includes('@')) return null
            if (!profiles.has(key)) {
                profiles.set(key, {
                    email: String(email).trim(),
                    level: null,
                    lifetimeEarn: null,
                    streakCounter: null,
                    streakProtectionEnabled: null,
                    streakProtectionDays: null
                })
            }
            return profiles.get(key)
        }

        const rows = this.db.prepare('SELECT snapshot FROM activity_runs ORDER BY started_at DESC LIMIT 60').all()
        for (const row of rows) {
            let snap
            try { snap = JSON.parse(row.snapshot) } catch { continue }
            for (const account of snap?.accounts || []) {
                const p = ensure(account?.email)
                if (!p) continue
                if (p.level == null && account.level != null) p.level = normalizeLevel(account.level)
                if (p.lifetimeEarn == null && Number.isFinite(account.lifetimeEarn)) p.lifetimeEarn = account.lifetimeEarn
                if (p.streakCounter == null && Number.isFinite(account.streakCounter)) p.streakCounter = account.streakCounter
                if (p.streakProtectionEnabled == null && typeof account.streakProtectionEnabled === 'boolean') p.streakProtectionEnabled = account.streakProtectionEnabled
                if (p.streakProtectionDays == null && Number.isFinite(account.streakProtectionDays)) p.streakProtectionDays = account.streakProtectionDays
            }
        }

        // 从历史原始事件兜底恢复等级与连签信息，无需等待下一轮签到即可生效
        const parseRows = this.db
            .prepare("SELECT account, title, message FROM activity_events WHERE title IN ('REACT-PARSE','ACCOUNT-INFO') ORDER BY id DESC LIMIT 400")
            .all()
        for (const ev of parseRows) {
            const msg = String(ev.message || '')
            if (ev.title === 'REACT-PARSE') {
                const accMatch = /(?:^|\|\s*)account=([^\s|]+@[^\s|]+)/.exec(msg)?.[1]
                const p = ensure(accMatch || ev.account)
                if (!p) continue
                const spEnabled = /(?:^|\|\s*)streakProtectionEnabled=(true|false)/.exec(msg)?.[1]
                const spDays = /(?:^|\|\s*)streakProtectionRemainingDays=(\d+)/.exec(msg)?.[1]
                const streak = /(?:^|\|\s*)streakCounter=(\d+)/.exec(msg)?.[1]
                const lvl = normalizeLevel(/(?:^|\|\s*)level=([^|]+)/.exec(msg)?.[1])
                if (p.streakProtectionEnabled == null && spEnabled != null) p.streakProtectionEnabled = spEnabled === 'true'
                if (p.streakProtectionDays == null && spDays != null) p.streakProtectionDays = Number(spDays)
                if (p.streakCounter == null && streak != null) p.streakCounter = Number(streak)
                if (p.level == null && lvl) p.level = lvl
            } else if (ev.title === 'ACCOUNT-INFO') {
                const p = ensure(ev.account)
                if (!p) continue
                const lvl = normalizeLevel(/(?:^|\|\s*)level=([^|]+)/.exec(msg)?.[1])
                const life = /(?:^|\|\s*)lifetimeEarn=(\d+)/.exec(msg)?.[1]
                if (p.level == null && lvl) p.level = lvl
                if (p.lifetimeEarn == null && life != null) p.lifetimeEarn = Number(life)
            }
        }

        return profiles
    }

    overview(now = Date.now(), { profiles = this.accountProfiles() } = {}) {
        this.expireStale()
        const today = dayAt(now, this.timezone)
        const days = Array.from({ length: 14 }, (_, i) => dayAt(now - (13 - i) * DAY_MS, this.timezone))
        const rows = this.db.prepare('SELECT * FROM activity_runs ORDER BY started_at DESC').all()
        const trend = days.map(day => {
            const selected = rows.filter(row => row.day === day)
            const reported = selected.filter(row => row.points != null)
            return { day, runs: selected.length, points: reported.length ? reported.reduce((n, row) => n + row.points, 0) : null }
        })
        const byAccount = new Map()
        for (const row of rows) {
            for (const account of JSON.parse(row.snapshot).accounts || []) {
                if (!account.email) continue
                const key = account.email.toLowerCase()
                const prof = profiles.get(key) || null
                const view = byAccount.get(key) || {
                    email: account.email,
                    todayPoints: null,
                    balance: null,
                    balanceAt: null,
                    lastState: row.state,
                    profile: prof
                }
                if (view.balance == null && Number.isFinite(account.finalPoints)) { view.balance = account.finalPoints; view.balanceAt = row.ended_at || row.updated_at }
                if (row.day === today && Number.isFinite(account.collectedPoints)) view.todayPoints = (view.todayPoints ?? 0) + account.collectedPoints
                byAccount.set(key, view)
            }
        }
        const todaySummary = this.day(today).summary
        return { today, timezone: this.timezone, trend, accounts: [...byAccount.values()],
            todayPoints: trend.at(-1).points, todayRuns: trend.at(-1).runs,
            attention: (todaySummary.attention || 0) + (todaySummary.failedRuns || 0),
            latest: rows.length ? this.runView(rows[0]) : null }
    }

    progress(id) {
        const last = this.db.prepare('SELECT at,title,message FROM activity_events WHERE run_id=? ORDER BY id DESC LIMIT 1').get(id)
        if (!last) return null
        const wait = this.db.prepare("SELECT message FROM activity_events WHERE run_id=? AND title='PANEL-WAIT' ORDER BY id DESC LIMIT 1").get(id)
        try {
            const value = JSON.parse(wait?.message || 'null')
            if (value && value.sinceTs + value.seconds * 1000 > Date.now()) last.wait = value
        } catch {}
        return last
    }

    detail(id) {
        const run = this.runView(this.db.prepare('SELECT * FROM activity_runs WHERE id=?').get(id))
        if (!run) throw Object.assign(new Error('未找到这轮签到记录'), { status: 404 })
        const tasks = this.db.prepare('SELECT * FROM activity_tasks WHERE run_id=? ORDER BY started_at,account,platform LIMIT 1000').all(id)
            .map(row => ({ account: row.account, platform: row.platform, category: row.category, label: row.label,
                state: row.state, startedAt: row.started_at, updatedAt: row.updated_at, points: row.points, message: row.message }))
        return { run, tasks }
    }

    logs(id, { before = Number.MAX_SAFE_INTEGER, level = 'all' } = {}) {
        this.detail(id)
        const rows = this.db.prepare(`SELECT id,at,account,platform,level,title,message FROM activity_events
            WHERE run_id=? AND id<? AND (?='all' OR level=?) ORDER BY id DESC LIMIT 201`).all(id, before, level, level)
        const more = rows.length > 200
        const logs = rows.slice(0, 200).reverse()
        return { logs, nextBefore: more ? logs[0].id : null }
    }

    close() { this.db.close() }
}
