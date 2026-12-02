/**
 * Regression Tests: Rate Limit Expiry Reset, 429 Status Code Mapping & Cumulative Wait Budget
 *
 * Verifies:
 * 1. clearExpiredLimits() resets account.consecutiveFailures to 0 when all limits on
 *    that account have expired, so the next 429 without serverResetMs starts from
 *    tier 0 (60000ms / 1m0s) instead of jumping straight to tier 1 (300000ms / 5m0s).
 * 2. clearExpiredLimits() preserves consecutiveFailures while another model on the
 *    same account is still actively rate-limited (or account.isRateLimited is true).
 * 3. parseError() maps 429 / RESOURCE_EXHAUSTED / QUOTA_EXHAUSTED to HTTP 429 with
 *    errorType 'rate_limit_error' while preserving the model name (including dotted
 *    names) and reset duration, plus Retry-After and Connection: close helpers.
 * 4. Single-account cooldown guard & per-request 60s cumulative wait budget cap with
 *    upstream AbortSignal compatibility.
 */

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║       RATE LIMIT RECOVERY & 429 MAPPING TEST SUITE          ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    const fs = await import('fs');
    const path = await import('path');
    const {
        clearExpiredLimits,
        markRateLimited,
        getConsecutiveFailures,
        isAllRateLimited,
        getAvailableAccounts,
        getMinWaitTimeMs
    } = await import('../src/account-manager/rate-limits.js');
    const { calculateSmartBackoff } = await import('../src/cloudcode/rate-limit-state.js');
    const { QUOTA_EXHAUSTED_BACKOFF_TIERS_MS, MAX_WAIT_BEFORE_ERROR_MS } = await import('../src/constants.js');
    const { parseError, applyRateLimitHeaders, applyConnectionCloseHeader } = await import('../src/server.js');
    const { sendMessage } = await import('../src/cloudcode/message-handler.js');
    const { sendMessageStream } = await import('../src/cloudcode/streaming-handler.js');

    let passed = 0;
    let failed = 0;

    function test(name, fn) {
        try {
            fn();
            console.log(`  ✓ ${name}`);
            passed++;
        } catch (e) {
            console.log(`  ✗ ${name}`);
            console.log(`    Error: ${e.message}`);
            failed++;
        }
    }

    async function testAsync(name, fn) {
        try {
            await fn();
            console.log(`  ✓ ${name}`);
            passed++;
        } catch (e) {
            console.log(`  ✗ ${name}`);
            console.log(`    Error: ${e.message}`);
            failed++;
        }
    }

    function assertEqual(actual, expected, message = '') {
        if (actual !== expected) {
            throw new Error(`${message}\nExpected: ${expected}\nActual: ${actual}`);
        }
    }

    function assertTrue(value, message = '') {
        if (!value) {
            throw new Error(message || 'Expected true but got false');
        }
    }

    const QUOTA_ERR_TEXT = '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';

    console.log('── clearExpiredLimits() & Backoff Tier Reset ─────────────────');

    test('resets consecutiveFailures to 0 when all model limits expire and restarts backoff at 1m0s', () => {
        const accounts = [{
            email: 'user@example.com',
            modelRateLimits: {},
            consecutiveFailures: 6
        }];

        markRateLimited(accounts, 'user@example.com', 60000, 'gemini-4-argon-high');
        assertEqual(getConsecutiveFailures(accounts, 'user@example.com'), 7, 'markRateLimited should increment consecutiveFailures');

        // Backoff before expiry should be capped at 5m0s (300000ms)
        const beforeExpiryMs = calculateSmartBackoff(QUOTA_ERR_TEXT, null, getConsecutiveFailures(accounts, 'user@example.com'));
        assertEqual(beforeExpiryMs, QUOTA_EXHAUSTED_BACKOFF_TIERS_MS[1], 'Should be at tier 1 (300000ms) while failures > 0');

        // Simulate cooldown expiration
        accounts[0].modelRateLimits['gemini-4-argon-high'].resetTime = Date.now() - 1000;
        const cleared = clearExpiredLimits(accounts);

        assertEqual(cleared, 1, 'Should clear 1 expired limit');
        assertEqual(accounts[0].modelRateLimits['gemini-4-argon-high'].isRateLimited, false, 'isRateLimited should be false');
        assertEqual(accounts[0].modelRateLimits['gemini-4-argon-high'].resetTime, null, 'resetTime should be null');
        assertEqual(getConsecutiveFailures(accounts, 'user@example.com'), 0, 'consecutiveFailures should reset to 0 after all limits expire');

        // Next 429 without explicit server reset should start from tier 0 (60000ms)
        const afterExpiryMs = calculateSmartBackoff(QUOTA_ERR_TEXT, null, getConsecutiveFailures(accounts, 'user@example.com'));
        assertEqual(afterExpiryMs, QUOTA_EXHAUSTED_BACKOFF_TIERS_MS[0], 'Should restart at tier 0 (60000ms) after cooldown expiry');
    });

    test('keeps consecutiveFailures while another model on the same account is still rate-limited', () => {
        const now = Date.now();
        const accounts = [{
            email: 'multi@example.com',
            consecutiveFailures: 4,
            modelRateLimits: {
                'gemini-4-argon-high': { isRateLimited: true, resetTime: now - 500, actualResetMs: 60000 },
                'gemini-4-hydrogen-high': { isRateLimited: true, resetTime: now + 120000, actualResetMs: 300000 }
            }
        }];

        const clearedFirst = clearExpiredLimits(accounts);
        assertEqual(clearedFirst, 1, 'Should clear only the expired model limit');
        assertEqual(getConsecutiveFailures(accounts, 'multi@example.com'), 4, 'Should preserve consecutiveFailures while another model limit is active');

        // Now expire the remaining model limit too
        accounts[0].modelRateLimits['gemini-4-hydrogen-high'].resetTime = Date.now() - 100;
        const clearedSecond = clearExpiredLimits(accounts);
        assertEqual(clearedSecond, 1, 'Should clear the second expired model limit');
        assertEqual(getConsecutiveFailures(accounts, 'multi@example.com'), 0, 'Should reset consecutiveFailures once all model limits expire');
    });

    test('keeps consecutiveFailures when account.isRateLimited is explicitly true', () => {
        const accounts = [{
            email: 'acct-flag@example.com',
            isRateLimited: true,
            consecutiveFailures: 3,
            modelRateLimits: {
                'gemini-4-argon-high': { isRateLimited: true, resetTime: Date.now() - 100, actualResetMs: 60000 }
            }
        }];

        const cleared = clearExpiredLimits(accounts);
        assertEqual(cleared, 1);
        assertEqual(getConsecutiveFailures(accounts, 'acct-flag@example.com'), 3, 'Should not reset consecutiveFailures while account.isRateLimited is true');
    });

    console.log('\n── parseError() HTTP 429 Restoration ─────────────────────────');

    test('maps RESOURCE_EXHAUSTED with reset time to HTTP 429 rate_limit_error', () => {
        const err = new Error('RESOURCE_EXHAUSTED: Rate limited on gemini-4-argon-high. Quota will reset after 4m59s. Next available: 2026-11-15T01:15:43.611Z');
        const parsed = parseError(err);
        assertEqual(parsed.statusCode, 429, 'statusCode should be 429');
        assertEqual(parsed.errorType, 'rate_limit_error', 'errorType should be rate_limit_error');
        assertEqual(
            parsed.errorMessage,
            'RESOURCE_EXHAUSTED: You have exhausted your capacity on gemini-4-argon-high. Quota will reset after 4m59s.'
        );
    });

    test('maps QUOTA_EXHAUSTED and dotted model names to HTTP 429 rate_limit_error', () => {
        const err = new Error('QUOTA_EXHAUSTED: Rate limited on gemini-3.8-flash-tiered. Quota will reset after 1m0s.');
        const parsed = parseError(err);
        assertEqual(parsed.statusCode, 429);
        assertEqual(parsed.errorType, 'rate_limit_error');
        assertTrue(parsed.errorMessage.includes('gemini-3.8-flash-tiered'), `Expected full dotted model name, got: ${parsed.errorMessage}`);
    });

    test('maps raw 429 error without duration to HTTP 429 rate_limit_error fallback message', () => {
        const err = new Error('Stream error 429 {"model": "gemini-4-argon-high"}');
        const parsed = parseError(err);
        assertEqual(parsed.statusCode, 429);
        assertEqual(parsed.errorType, 'rate_limit_error');
        assertEqual(
            parsed.errorMessage,
            'RESOURCE_EXHAUSTED: You have exhausted your capacity on gemini-4-argon-high. Please wait for your quota to reset.'
        );
    });

    test('preserves HTTP 400 invalid_request_error for genuine invalid_request_error / INVALID_ARGUMENT', () => {
        const err = new Error('invalid_request_error: {"message":"Invalid model: unknown-model"}');
        const parsed = parseError(err);
        assertEqual(parsed.statusCode, 400);
        assertEqual(parsed.errorType, 'invalid_request_error');
        assertEqual(parsed.errorMessage, 'Invalid model: unknown-model');
    });

    test('parseError extracts retryAfterSeconds, applyRateLimitHeaders sets Retry-After only on 429, and applyConnectionCloseHeader handles 429/5xx', () => {
        const errWithMs = new Error('RESOURCE_EXHAUSTED: Rate limited on gemini-4-argon-high. Quota will reset after 4m50s.');
        errWithMs.retryAfterMs = 290100;
        const parsed = parseError(errWithMs);
        assertEqual(parsed.retryAfterSeconds, 291, 'Should ceil retryAfterMs to seconds');

        const errFromText = new Error('RESOURCE_EXHAUSTED: Rate limited on gemini-4-argon-high. Quota will reset after 4m59s.');
        assertEqual(parseError(errFromText).retryAfterSeconds, 299, 'Should parse 4m59s to 299s');

        const headers = {};
        const mockRes = { headersSent: false, setHeader: (k, v) => { headers[k] = v; } };
        applyRateLimitHeaders(mockRes, 429, parsed.retryAfterSeconds);
        assertEqual(headers['Retry-After'], '291', 'Should set Retry-After header on 429');
        assertEqual(applyConnectionCloseHeader(mockRes, 429), true, 'Should set Connection: close on 429');
        assertEqual(headers['Connection'], 'close', 'Connection header should be close');

        const non429Headers = {};
        const non429Res = { headersSent: false, setHeader: (k, v) => { non429Headers[k] = v; } };
        applyRateLimitHeaders(non429Res, 400, 120);
        assertEqual(non429Headers['Retry-After'], undefined, 'Should not set Retry-After on non-429');
        assertEqual(applyConnectionCloseHeader(non429Res, 400), false, 'Should not set Connection: close on 400');
        assertEqual(applyConnectionCloseHeader(non429Res, 503), true, 'Should set Connection: close on 503');
        assertEqual(non429Headers['Connection'], 'close');
    });

    console.log('\n── Single-Account Cooldown Guard (No Premature Optimistic Retry) ─');

    function createIsolatedAccountManager(accounts) {
        const calls = [];
        return {
            calls,
            accounts,
            getAccountCount: () => accounts.length,
            clearExpiredLimits: () => clearExpiredLimits(accounts),
            getAvailableAccounts: (model) => getAvailableAccounts(accounts, model),
            isAllAccountsInvalid: () => accounts.length > 0 && accounts.every(a => a.isInvalid),
            getInvalidAccounts: () => accounts.filter(a => a.isInvalid),
            isAllRateLimited: (model) => isAllRateLimited(accounts, model),
            getMinWaitTimeMs: (model) => getMinWaitTimeMs(accounts, model),
            getConsecutiveFailures: (email) => getConsecutiveFailures(accounts, email),
            selectAccount: (model) => {
                const avail = getAvailableAccounts(accounts, model);
                const acc = avail[0] || null;
                calls.push({
                    event: 'selectAccount',
                    at: Date.now(),
                    consecutiveFailures: acc ? (acc.consecutiveFailures || 0) : null,
                    isRateLimited: acc ? Boolean(acc.modelRateLimits?.[model]?.isRateLimited) : null
                });
                return { account: acc, waitMs: 0 };
            },
            getTokenForAccount: async () => {
                calls.push({ event: 'getTokenForAccount', at: Date.now() });
                throw new Error('TEST_SENTINEL_REACHED_UPSTREAM');
            }
        };
    }

    await testAsync('waitMs > MAX_WAIT_BEFORE_ERROR_MS fails fast with 429 + Retry-After on consecutive retries without resetting cooldown', async () => {
        const model = 'gemini-4-argon-high';
        const resetTime = Date.now() + MAX_WAIT_BEFORE_ERROR_MS + 180000; // ~5m
        const accounts = [{
            email: 'single@example.com',
            enabled: true,
            isInvalid: false,
            consecutiveFailures: 2,
            modelRateLimits: {
                [model]: { isRateLimited: true, resetTime, actualResetMs: 300000 }
            }
        }];
        const manager = createIsolatedAccountManager(accounts);
        const req = { model, messages: [{ role: 'user', content: 'hi' }] };

        // Simulate 3 rapid client retries (e.g. every 8-15s) while cooldown > 120s
        for (let i = 0; i < 3; i++) {
            let caught = null;
            try {
                await sendMessage(req, manager, false);
            } catch (err) {
                caught = err;
            }
            assertTrue(caught !== null, `Retry ${i + 1} should throw 429`);
            const parsed = parseError(caught);
            assertEqual(parsed.statusCode, 429, `Retry ${i + 1} should map to HTTP 429`);
            assertTrue(parsed.retryAfterSeconds > 120, `Retry ${i + 1} Retry-After should exceed 120s, got ${parsed.retryAfterSeconds}`);

            // Streaming path must also fail fast without resetting cooldown
            let streamCaught = null;
            try {
                await sendMessageStream(req, manager, false).next();
            } catch (err) {
                streamCaught = err;
            }
            assertTrue(streamCaught !== null, `Stream retry ${i + 1} should throw 429`);
            assertEqual(parseError(streamCaught).statusCode, 429);
        }

        assertEqual(manager.calls.length, 0, 'selectAccount/upstream must NOT be called while cooldown > 120s');
        assertEqual(accounts[0].modelRateLimits[model].isRateLimited, true, 'Unexpired rate limit must stay active');
        assertEqual(accounts[0].modelRateLimits[model].resetTime, resetTime, 'resetTime must not be wiped');
        assertEqual(accounts[0].consecutiveFailures, 2, 'consecutiveFailures must stay untouched until natural expiry');
    });

    await testAsync('waitMs <= MAX_WAIT_BEFORE_ERROR_MS waits for natural expiry and resets consecutiveFailures before retrying', async () => {
        const model = 'gemini-4-argon-high';
        const shortCooldownMs = 150;
        const resetTime = Date.now() + shortCooldownMs;
        const accounts = [{
            email: 'single@example.com',
            enabled: true,
            isInvalid: false,
            consecutiveFailures: 5,
            modelRateLimits: {
                [model]: { isRateLimited: true, resetTime, actualResetMs: 60000 }
            }
        }];
        const manager = createIsolatedAccountManager(accounts);
        const req = { model, messages: [{ role: 'user', content: 'hi' }] };

        let caught = null;
        try {
            await sendMessage(req, manager, false);
        } catch (err) {
            caught = err;
        }
        assertTrue(caught && caught.message === 'TEST_SENTINEL_REACHED_UPSTREAM', `Expected sentinel after expiry, got: ${caught?.message}`);
        assertEqual(manager.calls[0].event, 'selectAccount');
        assertTrue(manager.calls[0].at >= resetTime, `selectAccount (${manager.calls[0].at}) must run AFTER resetTime (${resetTime})`);
        assertEqual(manager.calls[0].consecutiveFailures, 0, 'consecutiveFailures must reset to 0 after natural cooldown expiry');
        assertEqual(manager.calls[0].isRateLimited, false, 'modelRateLimits must be cleared after natural expiry');

        // Verify streaming handler follows the exact same wait + natural expiry contract
        const resetTime2 = Date.now() + shortCooldownMs;
        accounts[0].consecutiveFailures = 3;
        accounts[0].modelRateLimits[model] = { isRateLimited: true, resetTime: resetTime2, actualResetMs: 60000 };
        manager.calls.length = 0;

        let streamCaught = null;
        try {
            await sendMessageStream(req, manager, false).next();
        } catch (err) {
            streamCaught = err;
        }
        assertTrue(streamCaught && streamCaught.message === 'TEST_SENTINEL_REACHED_UPSTREAM', `Expected stream sentinel after expiry, got: ${streamCaught?.message}`);
        assertTrue(manager.calls[0].at >= resetTime2, 'Stream selectAccount must run AFTER resetTime');
        assertEqual(manager.calls[0].consecutiveFailures, 0, 'Stream path must also have consecutiveFailures reset to 0 on expiry');
    });

    test('server.js /v1/messages does not call resetAllRateLimits() prematurely', () => {
        const serverSrc = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
        assertTrue(!serverSrc.includes('resetAllRateLimits('), 'server.js must not call resetAllRateLimits() on unexpired cooldowns');
        assertTrue(serverSrc.includes('clearExpiredLimits()'), 'server.js should call clearExpiredLimits() instead');
    });

    console.log('\n── Per-Request Cumulative Wait Budget Cap & AbortSignal ─────');

    await testAsync('fails fast with HTTP 429 when next cooldown wait would exceed ANTIGRAVITY_MAX_CUMULATIVE_WAIT_MS (non-streaming & streaming)', async () => {
        const prevBudget = process.env.ANTIGRAVITY_MAX_CUMULATIVE_WAIT_MS;
        process.env.ANTIGRAVITY_MAX_CUMULATIVE_WAIT_MS = '1000';
        try {
            const model = 'gemini-4-hydrogen-tiered-high';
            // 5000ms is <= MAX_WAIT_BEFORE_ERROR_MS (120000ms), so without the
            // per-request cumulative wait cap this would sleep 5.5s instead of failing fast.
            const resetTime = Date.now() + 5000;
            const accounts = [{
                email: 'budget@example.com',
                enabled: true,
                isInvalid: false,
                consecutiveFailures: 1,
                modelRateLimits: {
                    [model]: { isRateLimited: true, resetTime, actualResetMs: 60000 }
                }
            }];
            const manager = createIsolatedAccountManager(accounts);
            const req = { model, messages: [{ role: 'user', content: 'hi' }] };

            const t0 = Date.now();
            let nonStreamErr = null;
            try {
                await sendMessage(req, manager, false);
            } catch (err) {
                nonStreamErr = err;
            }
            const elapsedNonStream = Date.now() - t0;
            assertTrue(nonStreamErr !== null, 'Expected non-streaming call to fail fast with 429');
            assertTrue(elapsedNonStream < 500, `Expected fail-fast (<500ms), took ${elapsedNonStream}ms`);
            const parsedNonStream = parseError(nonStreamErr);
            assertEqual(parsedNonStream.statusCode, 429, 'Non-streaming cumulative cap error must map to HTTP 429');
            assertEqual(parsedNonStream.errorType, 'rate_limit_error');
            assertTrue(parsedNonStream.retryAfterSeconds >= 4, `Expected Retry-After >= 4s, got ${parsedNonStream.retryAfterSeconds}`);

            const t1 = Date.now();
            let streamErr = null;
            try {
                await sendMessageStream(req, manager, false).next();
            } catch (err) {
                streamErr = err;
            }
            const elapsedStream = Date.now() - t1;
            assertTrue(streamErr !== null, 'Expected streaming call to fail fast with 429');
            assertTrue(elapsedStream < 500, `Expected streaming fail-fast (<500ms), took ${elapsedStream}ms`);
            const parsedStream = parseError(streamErr);
            assertEqual(parsedStream.statusCode, 429, 'Streaming cumulative cap error must map to HTTP 429');
            assertEqual(parsedStream.errorType, 'rate_limit_error');
            assertTrue(parsedStream.retryAfterSeconds >= 4, `Expected streaming Retry-After >= 4s, got ${parsedStream.retryAfterSeconds}`);
            assertEqual(manager.calls.length, 0, 'Must not call selectAccount/upstream when cumulative wait cap is exceeded');
            assertEqual(accounts[0].modelRateLimits[model].resetTime, resetTime, 'Must preserve existing account cooldown state');
        } finally {
            if (prevBudget === undefined) {
                delete process.env.ANTIGRAVITY_MAX_CUMULATIVE_WAIT_MS;
            } else {
                process.env.ANTIGRAVITY_MAX_CUMULATIVE_WAIT_MS = prevBudget;
            }
        }
    });

    await testAsync('streaming sleepWithBudget aborts immediately when client AbortSignal fires', async () => {
        const model = 'gemini-4-hydrogen-tiered-high';
        const resetTime = Date.now() + 10000;
        const accounts = [{
            email: 'abort@example.com',
            enabled: true,
            isInvalid: false,
            consecutiveFailures: 1,
            modelRateLimits: {
                [model]: { isRateLimited: true, resetTime, actualResetMs: 60000 }
            }
        }];
        const manager = createIsolatedAccountManager(accounts);
        const req = { model, messages: [{ role: 'user', content: 'hi' }] };
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error('CLIENT_GONE')), 50);

        const t0 = Date.now();
        let caught = null;
        try {
            await sendMessageStream(req, manager, false, { signal: controller.signal }).next();
        } catch (err) {
            caught = err;
        }
        const elapsed = Date.now() - t0;
        assertTrue(caught && caught.message === 'CLIENT_GONE', `Expected abort reason CLIENT_GONE, got: ${caught?.message}`);
        assertTrue(elapsed < 500, `Expected immediate abort (<500ms), took ${elapsed}ms`);
    });

    console.log('\n' + '═'.repeat(60));
    console.log(`Tests completed: ${passed} passed, ${failed} failed`);

    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
    console.error('Test suite failed:', err);
    process.exit(1);
});
