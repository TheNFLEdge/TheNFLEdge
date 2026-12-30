const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    annotateCompletedCard,
    enforceSequentialTarget,
    loadAndValidateRotationState,
    mergeProviderResults,
    normalizeApiSportsGame,
    normalizeApiSportsEvent,
    normalizeHighlightlyMatch,
    normalizeOddsApiScore,
    normalizeProviderScore,
    parseTargetOverride,
    recoverProjections,
    resolveTargetWeek,
    fetchEvents,
    requestJson,
    rotate,
    validateProjectionInputs,
    validateScheduleEventCollection
} = require('../nfl-fetch');

const TEAM_CODES = [
    'ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET',
    'GB', 'HOU', 'IND', 'JAX', 'KC', 'LAC', 'LAR', 'LV', 'MIA', 'MIN', 'NE',
    'NO', 'NYG', 'NYJ', 'PHI', 'PIT', 'SEA', 'SF', 'TB', 'TEN', 'WSH'
];

function scheduleMatchups(week = 17) {
    return Array.from({ length: 16 }, (_, index) => ({
        event_id: `${week}-${index + 1}`,
        date: `2026-12-${String(index + 1).padStart(2, '0')}T17:00:00Z`,
        away: TEAM_CODES[index * 2],
        home: TEAM_CODES[index * 2 + 1],
        line: `${TEAM_CODES[index * 2]} -1`,
        ou: 44.5
    }));
}

function scheduleEvent(week, index, completed) {
    const matchup = scheduleMatchups(week)[index];
    return {
        id: matchup.event_id,
        date: matchup.date,
        week: { number: week },
        season: { year: 2026, type: 2 },
        status: { type: { completed, state: completed ? 'post' : 'pre' } },
        competitions: [{
            odds: [],
            competitors: [
                { homeAway: 'away', team: { abbreviation: matchup.away }, score: completed ? 20 : undefined },
                { homeAway: 'home', team: { abbreviation: matchup.home }, score: completed ? 17 : undefined }
            ]
        }]
    };
}

function completedIssueHtml(week) {
    return `<h1>Week ${week} Picks</h1>\n${scheduleMatchups(week).map(matchup =>
        `<article class="game-card" data-game="${matchup.away}-${matchup.home}"><table><tr><td><b>Final Score:</b></td><td>${matchup.away} 20 - ${matchup.home} 17</td></tr></table></article>`
    ).join('\n')}`;
}

function event(week, date, completed = false) {
    return { week: { number: week }, date, status: { type: { completed, state: completed ? 'post' : 'pre' } } };
}

const weekTwoEvents = [
    event(2, '2026-09-18T00:15:00Z'),
    event(2, '2026-09-21T00:20:00Z'),
    event(4, '2026-09-19T00:15:00Z', true),
    event(5, '2026-09-20T00:15:00Z', true),
    event(3, '2026-09-25T00:15:00Z')
];

assert.strictEqual(resolveTargetWeek({
    now: new Date('2026-09-19T12:00:00Z'),
    events: weekTwoEvents,
    activeWeek: 2
}), 2);

assert.strictEqual(resolveTargetWeek({
    now: new Date('2026-09-22T12:00:00Z'),
    events: weekTwoEvents,
    activeWeek: 2
}), 3);

assert.strictEqual(resolveTargetWeek({
    now: new Date('2026-09-15T12:00:00Z'),
    events: [event(1, '2026-09-10T00:15:00Z'), event(2, '2026-09-18T00:15:00Z')],
    activeWeek: 1,
    leadDays: 3
}), 2);

assert.throws(() => enforceSequentialTarget(2, 5), /exactly one week/);
assert.strictEqual(resolveTargetWeek({ now: new Date(), events: weekTwoEvents, activeWeek: 2, override: '2' }), 2);
for (const value of ['0', '-1', 'two', '2.5', '19', '']) {
    assert.throws(() => parseTargetOverride(value), /Invalid NFL_TARGET_WEEK/);
}

assert.deepStrictEqual(normalizeProviderScore('New England Patriots', 'Seattle Seahawks', 10, 13, 'test'), {
    source: 'test', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13'
});
assert.deepStrictEqual(normalizeApiSportsGame({
    game: { status: { short: 'FT' }, teams: { away: { name: 'New England Patriots' }, home: { name: 'Seattle Seahawks' } }, scores: { away: { total: 10 }, home: { total: 13 } } }
}), {
    source: 'api-sports', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13'
});
assert.deepStrictEqual(normalizeOddsApiScore({
    completed: true,
    away_team: 'New England Patriots',
    home_team: 'Seattle Seahawks',
    scores: [
        { name: 'Seattle Seahawks', score: '13' },
        { name: 'New England Patriots', score: '10' }
    ]
}), {
    source: 'odds-api', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13'
});
assert.deepStrictEqual(normalizeHighlightlyMatch({
    completed: true, awayTeam: { name: 'New England Patriots', score: 10 }, homeTeam: { name: 'Seattle Seahawks', score: 13 }
}), {
    source: 'highlightly', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13'
});
assert.strictEqual(normalizeApiSportsGame({
    game: { status: { short: 'Q3' }, teams: { away: { name: 'New England Patriots' }, home: { name: 'Seattle Seahawks' } }, scores: { away: { total: 10 }, home: { total: 13 } } }
}), null);
const normalizedScheduleEvent = normalizeApiSportsEvent({
    game: {
        id: 123,
        date: '2026-09-20T17:00:00Z',
        stage: 'Regular Season',
        week: 'Week 3',
        teams: { away: { name: 'New England Patriots' }, home: { name: 'Seattle Seahawks' } },
        scores: { away: { total: 10 }, home: { total: 13 } },
        status: { short: 'FT' }
    }
});
assert.strictEqual(normalizedScheduleEvent.id, '123');
assert.strictEqual(normalizedScheduleEvent.week.number, 3);
assert.strictEqual(normalizedScheduleEvent.season.type, 2);
assert.strictEqual(normalizedScheduleEvent.status.type.completed, true);
assert.strictEqual(normalizedScheduleEvent.competitions[0].competitors[0].team.abbreviation, 'NE');
assert.strictEqual(mergeProviderResults([
    { source: 'api-sports', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13' },
    { source: 'highlightly', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13' }
], ['NE_SEA']).size, 1);
assert.throws(() => mergeProviderResults([
    { source: 'api-sports', away: 'NE', home: 'SEA', awayScore: 10, homeScore: 13, scoreString: 'NE 10 - SEA 13' },
    { source: 'highlightly', away: 'NE', home: 'SEA', awayScore: 14, homeScore: 13, scoreString: 'NE 14 - SEA 13' }
], ['NE_SEA']), /Fallback score disagreement/);

function annotatedCard(projected, line, score) {
    const block = `<article class="game-card" data-game="NE-SEA"><h2>Game 1</h2><p class="line">Line: ${line} O/U 44.5</p><table><tr><td><b>Projected Score:</b></td><td>${projected}</td></tr><tr><td><b>Final Score:</b></td><td><!--FINAL-SCORE-NE-SEA--></td></tr></table></article>`;
    return annotateCompletedCard(block, new Map([['NE_SEA', {
        scoreString: score,
        awayScore: Number(score.match(/NE (\d+)/)[1]),
        homeScore: Number(score.match(/SEA (\d+)/)[1])
    }]]));
}

const winnerAndTotal = annotatedCard('NE 17 - SEA 24', 'SEA -3', 'NE 10 - SEA 31');
assert.match(winnerAndTotal, / W&nbsp;\(U\)<\/span>/);
const rerun = annotateCompletedCard(winnerAndTotal, new Map([['NE_SEA', {
    scoreString: 'NE 10 - SEA 24',
    awayScore: 10,
    homeScore: 24
}]]));
assert.strictEqual((rerun.match(/\bW\b/g) || []).length, 1);
assert.strictEqual((rerun.match(/\((O|U)\)/g) || []).length, 1);

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nfl-rotation-'));
const issue = '<h1>Week 2 Picks</h1>\r\n<article class="game-card"></article>';
const issuePath = path.join(temporaryRoot, 'nfle26-02.htm');
fs.writeFileSync(issuePath, issue);
const hash = crypto.createHash('sha256').update(issue.replace(/\r\n/g, '\n')).digest('hex');
fs.writeFileSync(path.join(temporaryRoot, 'nfl_rotation_state.json'), JSON.stringify({
    schema_version: 1,
    season: 2026,
    active_week: 2,
    active_issue: 'nfle26-02.htm',
    active_issue_sha256: hash,
    generated_at: '2026-09-16T03:30:00Z',
    generated_by: 'rotation',
    viewport: 'nfleTMP.htm'
}));
assert.strictEqual(loadAndValidateRotationState(temporaryRoot, 2026).state.active_week, 2);
fs.writeFileSync(path.join(temporaryRoot, 'nfle26-05.htm'), '<h1>Week 5 Picks</h1>');
fs.writeFileSync(path.join(temporaryRoot, 'nfleTMP.htm'), '<h1>corrupted viewport</h1>');
assert.strictEqual(loadAndValidateRotationState(temporaryRoot, 2026).state.active_issue, 'nfle26-02.htm');
fs.appendFileSync(issuePath, 'changed');
assert.throws(() => loadAndValidateRotationState(temporaryRoot, 2026), /SHA-256/);
fs.rmSync(temporaryRoot, { recursive: true, force: true });

console.log('NFL rotation and score annotation tests passed');

async function verifyRequestIsolation() {
    const originalFetch = global.fetch;
    let attempts = 0;
    let countedSuccesses = 0;
    global.fetch = async (_url, options) => {
        attempts += 1;
        assert.ok(options.signal instanceof AbortSignal);
        assert.strictEqual(options.signal.aborted, false);
        if (attempts === 1) throw new Error('temporary network failure');
        return { ok: true, json: async () => ({ events: [] }) };
    };
    try {
        const payload = await requestJson('https://example.test/data', {}, 'test API', {
            recordSuccess: () => { countedSuccesses += 1; }
        });
        assert.deepStrictEqual(payload, { events: [] });
        assert.strictEqual(attempts, 2);
        assert.strictEqual(countedSuccesses, 1);

        attempts = 0;
        global.fetch = async () => {
            attempts += 1;
            throw new Error('persistent network failure');
        };
        await assert.rejects(requestJson('https://example.test/data', {}, 'test API'), /persistent network failure/);
        assert.strictEqual(attempts, 2);

        let requestedUrl;
        global.fetch = async url => {
            requestedUrl = new URL(url);
            return { ok: true, json: async () => ({ events: [] }) };
        };
        await fetchEvents(2026, 2, undefined, 17);
        assert.strictEqual(requestedUrl.searchParams.get('week'), '17');
        await fetchEvents(2026, 2);
        assert.strictEqual(requestedUrl.searchParams.has('week'), false);
    } finally {
        global.fetch = originalFetch;
    }
}

async function verifyProjectionRecoveryGuardrails() {
    const matchups = scheduleMatchups();
    const stats = Object.fromEntries(TEAM_CODES.map(team => [
        team, { pf_sum: 80, pa_sum: 64, wins: 2, gp: 4 }
    ]));
    validateProjectionInputs(matchups, stats, 17);
    assert.throws(() => validateProjectionInputs(matchups.slice(0, 15), stats, 17), /expected 16/);
    const duplicate = matchups.map(matchup => ({ ...matchup }));
    duplicate[15] = { ...duplicate[0], event_id: 'duplicate-game' };
    assert.throws(() => validateProjectionInputs(duplicate, stats, 17), /duplicate matchup/);
    const invalid = matchups.map(matchup => ({ ...matchup }));
    invalid[0].home = 'XXX';
    assert.throws(() => validateProjectionInputs(invalid, stats, 17), /invalid teams/);
    const invalidStats = { ...stats, BAL: { ...stats.BAL, gp: 0 } };
    assert.throws(() => validateProjectionInputs(matchups, invalidStats, 17), /statistics are missing for BAL/);
    const unclassifiedFallbackEvent = { ...scheduleEvent(17, 0, false), source: 'api-sports-schedule', season: { year: 2026 } };
    assert.throws(() => validateScheduleEventCollection([unclassifiedFallbackEvent], 2026), /not marked as regular-season/);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nfl-rotation-schedule-'));
    const issuePath = path.join(root, 'nfle26-16.htm');
    const statePath = path.join(root, 'nfl_rotation_state.json');
    const viewportPath = path.join(root, 'nfleTMP.htm');
    const archiveDir = path.join(root, 'archives', '2026');
    const archivePath = path.join(archiveDir, 'nfle26-16F.htm');
    fs.mkdirSync(archiveDir, { recursive: true });
    const issueHtml = completedIssueHtml(16);
    fs.writeFileSync(issuePath, issueHtml);
    fs.writeFileSync(viewportPath, 'old viewport\n');
    fs.writeFileSync(archivePath, 'archived week\n');
    const issueHash = crypto.createHash('sha256').update(issueHtml.replace(/\r\n/g, '\n')).digest('hex');
    const state = {
        schema_version: 1,
        season: 2026,
        active_week: 16,
        active_issue: 'nfle26-16.htm',
        active_issue_sha256: issueHash
    };
    fs.writeFileSync(statePath, JSON.stringify(state));
    const protectedFiles = [issuePath, statePath, viewportPath, archivePath];
    const before = protectedFiles.map(file => fs.readFileSync(file));
    const events = [
        ...Array.from({ length: 16 }, (_, index) => scheduleEvent(16, index, true)),
        ...Array.from({ length: 15 }, (_, index) => scheduleEvent(17, index, false)),
        { ...scheduleEvent(18, 0, true), season: { year: 2025, type: 2 } }
    ];
    const recoveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nfl-projection-recovery-'));
    const recoveryIssuePath = path.join(recoveryRoot, 'nfle26-17.htm');
    const recoveryHtml = '<h1>Week 17 Picks</h1><article class="game-card">partial</article>';
    fs.writeFileSync(recoveryIssuePath, recoveryHtml);
    const recoveryStatePath = path.join(recoveryRoot, 'nfl_rotation_state.json');
    const recoveryState = {
        schema_version: 1,
        season: 2026,
        active_week: 17,
        active_issue: 'nfle26-17.htm',
        active_issue_sha256: crypto.createHash('sha256').update(recoveryHtml).digest('hex')
    };
    fs.writeFileSync(recoveryStatePath, JSON.stringify(recoveryState));
    const recoveryViewportPath = path.join(recoveryRoot, 'nfleTMP.htm');
    const recoveryArchiveDir = path.join(recoveryRoot, 'archives', '2026');
    fs.mkdirSync(recoveryArchiveDir, { recursive: true });
    const recoveryArchivePath = path.join(recoveryArchiveDir, 'nfle26-16F.htm');
    fs.writeFileSync(recoveryViewportPath, 'old viewport\n');
    fs.writeFileSync(recoveryArchivePath, 'archived week\n');
    const recoveryProtected = [recoveryIssuePath, recoveryStatePath, recoveryViewportPath, recoveryArchivePath];
    const recoveryBefore = recoveryProtected.map(file => fs.readFileSync(file));
    let generatorCalls = 0;

    try {
        const rotationWeeksRequested = [];
        await assert.rejects(rotate({ recordSuccess() {} }, {
            rootDir: root,
            season: 2026,
            targetWeek: 17,
            fetchEvents: async (_season, _seasonType, _runContext, week) => {
                rotationWeeksRequested.push(week);
                return events;
            }
        }), /expected 16 regular-season matchups, received 15/);
        assert.deepStrictEqual(rotationWeeksRequested, [undefined, 16, 17]);
        assert.deepStrictEqual(protectedFiles.map(file => fs.readFileSync(file)), before);

        let fetched = false;
        await assert.rejects(recoverProjections({ recordSuccess() {} }, {
            rootDir: root,
            season: 2026,
            week: 15,
            fetchEvents: async () => {
                fetched = true;
                return [];
            }
        }), /requested 2026 Week 15/);
        assert.strictEqual(fetched, false);

        const recoveryEvents = [
            ...Array.from({ length: 16 }, (_, index) => scheduleEvent(16, index, true)),
            ...events.slice(16)
        ];
        await assert.rejects(recoverProjections({ recordSuccess() {} }, {
            rootDir: recoveryRoot,
            season: 2026,
            week: 17,
            fetchEvents: async () => recoveryEvents,
            mergeOdds: async matchups => matchups,
            generate: () => { generatorCalls += 1; }
        }), /expected 16 regular-season matchups, received 15/);
        assert.strictEqual(generatorCalls, 0);
        assert.deepStrictEqual(recoveryProtected.map(file => fs.readFileSync(file)), recoveryBefore);

        const completeCalendarEvents = [
            ...Array.from({ length: 16 }, (_, index) => scheduleEvent(16, index, true)),
            scheduleEvent(17, 0, false),
            { ...scheduleEvent(18, 0, true), season: { year: 2025, type: 2 } },
            { ...scheduleEvent(1, 0, false), season: { year: 2026, type: 1 } }
        ];
        const completeWeekEvents = Array.from({ length: 16 }, (_, index) => scheduleEvent(17, index, false));
        const recoveryWeeksRequested = [];
        await recoverProjections({ recordSuccess() {} }, {
            rootDir: recoveryRoot,
            season: 2026,
            week: 17,
            fetchEvents: async (_season, _seasonType, _runContext, requestedWeek) => {
                recoveryWeeksRequested.push(requestedWeek);
                return requestedWeek === undefined ? completeCalendarEvents : completeWeekEvents;
            },
            mergeOdds: async matchups => matchups,
            generate: ({ handoff }) => {
                generatorCalls += 1;
                assert.strictEqual(handoff.matchups.length, 16);
            }
        });
        assert.deepStrictEqual(recoveryWeeksRequested, [undefined, 17]);
        assert.strictEqual(generatorCalls, 1);
        assert.deepStrictEqual(recoveryProtected.map(file => fs.readFileSync(file)), recoveryBefore);
        const recoveredHtml = completedIssueHtml(17);
        fs.writeFileSync(recoveryIssuePath, recoveredHtml);
        fs.writeFileSync(path.join(recoveryRoot, 'nfl_projection_recovery.json'), JSON.stringify({
            schema_version: 1,
            season: 2026,
            active_week: 17,
            active_issue: 'nfle26-17.htm',
            source_state_sha256: recoveryState.active_issue_sha256,
            recovered_issue_sha256: crypto.createHash('sha256').update(recoveredHtml).digest('hex'),
            generated_by: 'manual-projection-recovery'
        }));
        assert.strictEqual(loadAndValidateRotationState(recoveryRoot, 2026).state.active_week, 17);
        fs.appendFileSync(recoveryIssuePath, 'tampered');
        assert.throws(() => loadAndValidateRotationState(recoveryRoot, 2026), /SHA-256/);

        const weeklyWorkflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'nfl-weekly.yml'), 'utf8');
        assert.match(weeklyWorkflow, /name: Archive completed NFL week\r?\n\s+if: \$\{\{ steps\.fetch\.outcome == 'success' \}\}/);
        const recoveryWorkflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'nfl-projection-recovery.yml'), 'utf8');
        assert.match(recoveryWorkflow, /^on:\r?\n  workflow_dispatch:/m);
        assert.doesNotMatch(recoveryWorkflow, /^\s+(?:schedule|push):/m);
        assert.match(recoveryWorkflow, /target_week:/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(recoveryRoot, { recursive: true, force: true });
    }
}

Promise.all([verifyRequestIsolation(), verifyProjectionRecoveryGuardrails()]).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
