// ==============================================================================
// WISHRITE INVENTORY — PHASE 1 SECURITY & SESSION HARDENING TEST SUITE
// 100% Isolated: Uses mock Supabase REST responses and test INVENTORY_AUTH_SECRET.
// NEVER touches production Supabase.
// ==============================================================================

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const TEST_SECRET = 'phase1-test-inventory-auth-secret-hmac-256!';
process.env.INVENTORY_AUTH_SECRET = TEST_SECRET;

import { app } from '../server.js';
import {
    signEmployeeToken,
    verifyEmployeeToken,
    EMPLOYEE_TOKEN_TTL_MS
} from '../backend/auth.js';
import { adminClient } from '../backend/supabase-client.js';
import { resetLoginRateLimits, issueCreatorSession } from '../backend/creator.js';
import { writeLocalStore } from '../backend/creator-wallet.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.join(__dirname, '..');

let server;
let baseUrl = '';
const originalFetch = globalThis.fetch;

const mockEmployees = [
    { employee_id: 1, user_id: 'DEWR00001', email_id: 'admin@wishrite.test', first_name: 'Deepak', role: 'Admin', pin: '700092', password: '700092', is_active: true },
    { employee_id: 2, user_id: 'MGR00001', email_id: 'manager@wishrite.test', first_name: 'Maya', role: 'Manager', pin: '1111', password: '1111', is_active: true },
    { employee_id: 3, user_id: 'AGT00001', email_id: 'agent@wishrite.test', first_name: 'Arjun', role: 'Agent', pin: '2222', password: '2222', is_active: true },
    { employee_id: 4, user_id: 'INACT01', email_id: 'inactive@wishrite.test', first_name: 'Old', role: 'Admin', pin: '3333', password: '3333', is_active: false }
];

const mockTables = {
    employees: mockEmployees,
    customers: [
        { id: 'c1111111-1111-1111-1111-111111111111', customer_name: 'Ananya', customer_email: 'ananya@example.com', customer_phone: '9876543210', wallet_balance: 100, points_balance: 50 }
    ],
    inventory: [
        { id: 1, product_code: 'CHN-0010', product_name: 'Silver Chain', category: 'Chain', status: 'Active', stock_quantity: 5, selling_price: 999 }
    ],
    product_images: [],
    ai_image_jobs: [],
    categories: [{ id: 'cat-1', category_name: 'Chain', code_prefix: 'CHN' }],
    offers: [{ id: 'off-1', title: 'Festive Welcome', is_active: true }],
    sales: [],
    orders: [],
    occasion_settings: [{ id: 1, occasion_slug: 'diwali', occasion_name: 'Diwali', is_selected: true, is_active: false }],
    occasion_inventory: [],
    occasion_product_images: [],
    business_config: [{ id: 1, shop_name: 'WishRite' }],
    promo_codes: [{ id: 'p1', code: 'BINJARATECH', visibility: 'public', show_in_storefront: false, discount_type: 'percentage', discount_value: 20, is_active: true }],
    promo_code_invites: [],
    promo_code_usages: [],
    influencers: [
        {
            influencer_id: 'inf-1111-2222-3333-444444444444',
            id: 'inf-1111-2222-3333-444444444444',
            influencer_code: 'INF001',
            name: 'Public Creator',
            influencer_name: 'Public Creator',
            instagram_id: 'public.creator',
            public_slug: 'public.creator',
            status: 'active',
            commission_rate: 10,
            email: 'creator@wishrite.test'
        }
    ],
    influencer_accounts: [
        {
            id: 'acc-1111-2222-3333-444444444444',
            influencer_id: 'inf-1111-2222-3333-444444444444',
            email: 'creator@wishrite.test',
            is_active: true
        }
    ],
    influencer_stats: [],
    influencer_links: [],
    influencer_attributions: [],
    influencer_clicks: [],
    influencer_order_attributions: [],
    influencer_wallets: [],
    influencer_wallet_transactions: [],
    influencer_withdrawals: [],
    influencer_payout_methods: [],
    influencer_points_accounts: [],
    influencer_points_transactions: [],
    creator_campaigns: [],
    creator_content: [],
    creator_tier_rules: [],
    creator_audit_logs: [],
    creator_rewards: [],
    creator_reward_redemptions: []
};

function matchesParams(row, searchParams) {
    for (const [k, v] of searchParams.entries()) {
        if (['select', 'order', 'limit'].includes(k)) continue;
        if (v.startsWith('eq.')) {
            if (String(row[k]) !== v.slice(3)) return false;
        }
    }
    return true;
}

before(async () => {
    globalThis.fetch = async (input, init = {}) => {
        const urlStr = typeof input === 'string' ? input : input.url;
        if (urlStr.includes('/rest/v1/')) {
            const u = new URL(urlStr);
            const table = u.pathname.split('/rest/v1/')[1].split('/')[0];
            const method = (init.method || 'GET').toUpperCase();
            const rows = mockTables[table] || [];

            if (method === 'GET') {
                let resRows = rows.filter(r => matchesParams(r, u.searchParams));
                const lim = parseInt(u.searchParams.get('limit') || '0', 10);
                if (lim > 0) resRows = resRows.slice(0, lim);
                return new Response(JSON.stringify(resRows), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (method === 'POST') {
                const body = JSON.parse(init.body || '{}');
                const items = Array.isArray(body) ? body : [body];
                const created = items.map((it, idx) => ({ employee_id: 100 + idx, id: `mock-${Date.now()}-${idx}`, ...it }));
                return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
            }
            if (method === 'PATCH') {
                const body = JSON.parse(init.body || '{}');
                const matched = [];
                for (let idx = 0; idx < rows.length; idx++) {
                    if (matchesParams(rows[idx], u.searchParams)) {
                        rows[idx] = { ...rows[idx], ...body };
                        matched.push(rows[idx]);
                    }
                }
                return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (method === 'DELETE') {
                return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
        }
        if (!urlStr.startsWith('http://127.0.0.1:')) {
            throw new Error(`Blocked unexpected external network call in isolated test: ${urlStr}`);
        }
        return originalFetch(input, init);
    };

    await new Promise((resolve) => {
        server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            baseUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

beforeEach(() => {
    process.env.INVENTORY_AUTH_SECRET = TEST_SECRET;
});

after(async () => {
    globalThis.fetch = originalFetch;
    if (server) await new Promise(resolve => server.close(resolve));
});

describe('PHASE 1 SECURITY HARDENING — AUTH & ROUTE AUTHORIZATION', () => {

    it('1. Login and token issuance fail closed if INVENTORY_AUTH_SECRET is missing (no service-role fallback)', async () => {
        delete process.env.INVENTORY_AUTH_SECRET;
        assert.throws(() => signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' }), { code: 'AUTH_CONFIG_MISSING' });

        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: 'DEWR00001', pin: '700092' })
        });
        assert.equal(loginRes.status, 503);
        const loginBody = await loginRes.json();
        assert.equal(loginBody.error?.code, 'AUTH_CONFIG_MISSING');

        const verifyRes = verifyEmployeeToken('wrt_abc.0000000000000000000000000000000000000000000000000000000000000000');
        assert.equal(verifyRes.valid, false);
        assert.equal(verifyRes.code, 'AUTH_CONFIG_MISSING');
    });

    it('2. Login issues HMAC-SHA256 signed wrt_ token and validates cleanly via /api/auth/verify', async () => {
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: 'DEWR00001', pin: '700092' })
        });
        assert.equal(loginRes.status, 200);
        const loginBody = await loginRes.json();
        assert.equal(loginBody.success, true);
        assert.equal(loginBody.data.user.user_id, 'DEWR00001');
        assert.equal(loginBody.data.user.role, 'Admin');
        assert.ok(loginBody.data.token.startsWith('wrt_'));
        assert.equal(loginBody.data.token.slice(4).split('.').length, 2, 'Signed token must have payload.hmac format');

        const verifyRes = await fetch(`${baseUrl}/api/auth/verify`, {
            headers: { 'Authorization': `Bearer ${loginBody.data.token}` }
        });
        assert.equal(verifyRes.status, 200);
        const verifyBody = await verifyRes.json();
        assert.equal(verifyBody.data.user.user_id, 'DEWR00001');
    });

    it('3. Rejects invalid signatures, forged unsigned wrt_ tokens, expired tokens, and future-dated tokens', async () => {
        const adminToken = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' });
        const [payloadSeg, sigSeg] = adminToken.slice(4).split('.');

        // 3a. Tampered signature (flipped first hex char)
        const flippedChar = sigSeg[0] === 'a' ? 'b' : 'a';
        const badSigToken = `wrt_${payloadSeg}.${flippedChar}${sigSeg.slice(1)}`;
        const badSigRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${badSigToken}` }
        });
        assert.equal(badSigRes.status, 401);

        // 3b. Forged unsigned legacy wrt_ token containing real Admin ID DEWR00001
        const forgedUnsigned = 'wrt_' + Buffer.from(`DEWR00001:${Date.now()}`).toString('base64');
        const forgedRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${forgedUnsigned}` }
        });
        assert.equal(forgedRes.status, 401);

        // 3c. Expired token (exp in the past)
        const expiredToken = signEmployeeToken(
            { user_id: 'DEWR00001', role: 'Admin' },
            { iat: Date.now() - 10000, exp: Date.now() - 5000 }
        );
        const expRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${expiredToken}` }
        });
        assert.equal(expRes.status, 401);

        // 3d. Exceeded 30-day max age token
        const staleToken = signEmployeeToken(
            { user_id: 'DEWR00001', role: 'Admin' },
            { iat: Date.now() - EMPLOYEE_TOKEN_TTL_MS - 5000, exp: Date.now() + 60000 }
        );
        const staleRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${staleToken}` }
        });
        assert.equal(staleRes.status, 401);

        // 3e. Future-dated token beyond 60s clock skew (e.g. +1 hour)
        const futureToken = signEmployeeToken(
            { user_id: 'DEWR00001', role: 'Admin' },
            { iat: Date.now() + 3600_000, exp: Date.now() + 7200_000 }
        );
        const futureRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${futureToken}` }
        });
        assert.equal(futureRes.status, 401);

        // 3f. Small clock skew within 60s tolerance (+20s) is accepted
        const skewOkToken = signEmployeeToken(
            { user_id: 'DEWR00001', role: 'Admin' },
            { iat: Date.now() + 20_000, exp: Date.now() + 3600_000 }
        );
        const skewOkRes = await fetch(`${baseUrl}/api/auth/verify`, {
            headers: { 'Authorization': `Bearer ${skewOkToken}` }
        });
        assert.equal(skewOkRes.status, 200);

        // 3g. Inactive Admin account rejected with 403
        const inactiveToken = signEmployeeToken({ user_id: 'INACT01', role: 'Admin' });
        const inactiveRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${inactiveToken}` }
        });
        assert.equal(inactiveRes.status, 403);
    });

    it('4. Protects /api/employees, /api/customers*, and /api/db/:table across unauthenticated, Creator, Manager, Agent & Admin', async () => {
        const adminToken = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' });
        const managerToken = signEmployeeToken({ user_id: 'MGR00001', role: 'Manager' });
        const agentToken = signEmployeeToken({ user_id: 'AGT00001', role: 'Agent' });
        const creatorHeader = { 'Authorization': 'Bearer crt_creator_session' };

        // --- Unauthenticated (401) ---
        for (const [method, url] of [
            ['GET', '/api/employees'],
            ['POST', '/api/employees'],
            ['GET', '/api/customers'],
            ['GET', '/api/customers/c1111111-1111-1111-1111-111111111111'],
            ['POST', '/api/customers'],
            ['PATCH', '/api/customers/c1111111-1111-1111-1111-111111111111'],
            ['POST', '/api/customers/c1111111-1111-1111-1111-111111111111/adjust-balance'],
            ['GET', '/api/db/promo_codes'],
            ['GET', '/api/db/employees'],
            ['GET', '/api/db/customers'],
            ['POST', '/api/db/inventory'],
            ['DELETE', '/api/db/inventory?filterKey=product_code&filterVal=CHN-0010']
        ]) {
            const res = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
            assert.equal(res.status, 401, `Unauthenticated ${method} ${url} must return 401`);
        }

        // --- Creator Token (403) ---
        for (const url of ['/api/employees', '/api/customers', '/api/db/inventory', '/api/db/promo_codes']) {
            const res = await fetch(`${baseUrl}${url}`, { headers: creatorHeader });
            assert.equal(res.status, 403, `Creator token on ${url} must return 403`);
        }

        // --- Blocked Sensitive Tables via /api/db/:table (403 even for Admin) ---
        for (const table of ['employees', 'promo_codes', 'promo_code_invites', 'promo_code_usages', 'influencer_wallets']) {
            const res = await fetch(`${baseUrl}/api/db/${table}`, {
                headers: { 'Authorization': `Bearer ${adminToken}` }
            });
            assert.equal(res.status, 403, `Admin direct /api/db/${table} proxy must return 403`);
        }

        // --- Manager Permissions ---
        const mgrEmp = await fetch(`${baseUrl}/api/employees`, { headers: { 'Authorization': `Bearer ${managerToken}` } });
        assert.equal(mgrEmp.status, 403, 'Manager cannot access /api/employees');

        const mgrPromo = await fetch(`${baseUrl}/api/admin/promo-codes`, { headers: { 'Authorization': `Bearer ${managerToken}` } });
        assert.equal(mgrPromo.status, 403, 'Manager cannot access /api/admin/promo-codes');

        const mgrBizWrite = await fetch(`${baseUrl}/api/db/business_config`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 1 })
        });
        assert.equal(mgrBizWrite.status, 403, 'Manager cannot mutate business_config');

        const mgrCust = await fetch(`${baseUrl}/api/customers`, { headers: { 'Authorization': `Bearer ${managerToken}` } });
        assert.equal(mgrCust.status, 200, 'Manager CAN read /api/customers');

        const mgrSales = await fetch(`${baseUrl}/api/db/sales`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ product_code: 'CHN-0010', quantity: 1 })
        });
        assert.equal(mgrSales.status, 201, 'Manager CAN record invoice sales');

        // --- Agent Permissions ---
        const agtEmp = await fetch(`${baseUrl}/api/employees`, { headers: { 'Authorization': `Bearer ${agentToken}` } });
        assert.equal(agtEmp.status, 403, 'Agent cannot access /api/employees');

        const agtCust = await fetch(`${baseUrl}/api/customers`, { headers: { 'Authorization': `Bearer ${agentToken}` } });
        assert.equal(agtCust.status, 403, 'Agent cannot access /api/customers');

        const agtProxyCust = await fetch(`${baseUrl}/api/db/customers`, { headers: { 'Authorization': `Bearer ${agentToken}` } });
        assert.equal(agtProxyCust.status, 403, 'Agent cannot access /api/db/customers');

        const agtInvDel = await fetch(`${baseUrl}/api/db/inventory?filterKey=product_code&filterVal=CHN-0010`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${agentToken}` }
        });
        assert.equal(agtInvDel.status, 403, 'Agent cannot delete inventory via /api/db/inventory');

        const agtInvPatch = await fetch(`${baseUrl}/api/db/inventory`, {
            method: 'PATCH',
            headers: { 'Authorization': `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ filterKey: 'product_code', filterVal: 'CHN-0010', occasion_featured: true })
        });
        assert.equal(agtInvPatch.status, 200, 'Agent CAN update inventory fields');

        // --- Admin Permissions ---
        const admEmp = await fetch(`${baseUrl}/api/employees`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
        assert.equal(admEmp.status, 200, 'Admin CAN read /api/employees');

        const admPromo = await fetch(`${baseUrl}/api/admin/promo-codes`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
        assert.equal(admPromo.status, 200, 'Admin CAN read /api/admin/promo-codes');

        const admBiz = await fetch(`${baseUrl}/api/db/business_config`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 1 })
        });
        assert.equal(admBiz.status, 201, 'Admin CAN update business_config');
    });

    it('5. Frontend logout clears both wishrite_user and wishrite_token, and rejects stale/unsigned restore', () => {
        const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8');
        const apiClientJs = fs.readFileSync(path.join(ROOT_DIR, 'js/api-client.js'), 'utf-8');

        // Confirm api-client does NOT fall back to wishrite_creator_token on non-creator routes
        assert.ok(!apiClientJs.includes("localStorage.getItem('wishrite_token') || localStorage.getItem('wishrite_creator_token')"));

        // Confirm session restoration validates token locally + calls verifySession()
        assert.ok(html.includes('isLocalInventoryTokenUsable(storedToken)'));
        assert.ok(html.includes('await window.WishRiteAPI.verifySession()'));

        // Execute logout() & isLocalInventoryTokenUsable() logic in isolated VM sandbox
        const storage = new Map([
            ['wishrite_user', JSON.stringify({ user_id: 'DEWR00001', role: 'Admin' })],
            ['wishrite_token', signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' })]
        ]);
        const mockLocalStorage = {
            getItem: k => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: k => storage.delete(k)
        };
        const mockElements = {
            'app-container': { style: { display: 'flex' } },
            'auth-wrapper': { style: { display: 'none' } },
            'login-form': { reset: () => {} },
            'login-connection-error': { innerText: '', classList: { remove: () => {} } }
        };

        // Extract exact helper block from index.html
        const startIdx = html.indexOf('function isLocalInventoryTokenUsable(');
        const endIdx = html.indexOf('function applyRolePermissions(');
        assert.ok(startIdx > 0 && endIdx > startIdx);
        const snippet = html.slice(startIdx, endIdx);

        const sandbox = {
            currentUser: { user_id: 'DEWR00001', role: 'Admin' },
            window: {},
            localStorage: mockLocalStorage,
            document: { getElementById: id => mockElements[id] || { style: {}, classList: { remove: () => {} } } },
            searchableDropdowns: { loginRole: { sync: () => {} } },
            showLoginConnectionError: () => {},
            atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
            Date, JSON, Number
        };
        vm.runInNewContext(snippet, sandbox);

        // Verify token usability helper behavior
        const validTok = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' });
        const unsignedLegacy = 'wrt_' + Buffer.from(`DEWR00001:${Date.now()}`).toString('base64');
        const expiredTok = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' }, { iat: Date.now() - 5000, exp: Date.now() - 1000 });

        assert.equal(sandbox.isLocalInventoryTokenUsable(validTok), true);
        assert.equal(sandbox.isLocalInventoryTokenUsable(unsignedLegacy), false);
        assert.equal(sandbox.isLocalInventoryTokenUsable(expiredTok), false);
        assert.equal(sandbox.isLocalInventoryTokenUsable(''), false);

        // Verify logout clears BOTH wishrite_user and wishrite_token
        sandbox.logout();
        assert.equal(storage.has('wishrite_user'), false, 'logout must remove wishrite_user');
        assert.equal(storage.has('wishrite_token'), false, 'logout must remove wishrite_token');
        assert.equal(sandbox.currentUser, null);
    });

    it('6. Phase 1B: Supabase Auth JWT never trusts user_metadata.role and enforces DB employee roles', async () => {
        const origAuth = adminClient?.auth;
        let currentMockUser = null;
        if (adminClient) {
            adminClient.auth = {
                getUser: async (tok) => {
                    if (tok === 'eyJhbGciOiJIUzI1NiJ9.mock.sig' && currentMockUser) {
                        return { data: { user: currentMockUser }, error: null };
                    }
                    return { data: { user: null }, error: { message: 'Invalid JWT' } };
                }
            };
        }

        try {
            // 6a. User-editable user_metadata.role='Admin' without DB employee record MUST be rejected (401)
            currentMockUser = {
                id: 'auth-attacker',
                email: 'attacker@example.com',
                role: 'authenticated',
                app_metadata: {},
                user_metadata: { role: 'Admin' }
            };
            const attackerRes = await fetch(`${baseUrl}/api/employees`, {
                headers: { 'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.mock.sig' }
            });
            assert.equal(attackerRes.status, 401, 'user_metadata.role=Admin alone must not authorize');

            // 6b. User-editable user_metadata.role='Admin' on a Manager DB employee MUST be enforced as Manager (403 on Admin route, 200 on Manager route)
            currentMockUser = {
                id: 'auth-manager',
                email: 'manager@wishrite.test',
                role: 'authenticated',
                app_metadata: {},
                user_metadata: { role: 'Admin' }
            };
            const mgrAdminRes = await fetch(`${baseUrl}/api/employees`, {
                headers: { 'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.mock.sig' }
            });
            assert.equal(mgrAdminRes.status, 403, 'DB role Manager must override spoofed user_metadata.role=Admin');

            const mgrCustRes = await fetch(`${baseUrl}/api/customers`, {
                headers: { 'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.mock.sig' }
            });
            assert.equal(mgrCustRes.status, 200, 'DB role Manager remains authorized for /api/customers');

            // 6c. Inactive DB employee via JWT MUST return 403 ACCOUNT_INACTIVE
            currentMockUser = {
                id: 'auth-inactive',
                email: 'inactive@wishrite.test',
                role: 'authenticated',
                app_metadata: {},
                user_metadata: { role: 'Admin' }
            };
            const inactiveJwtRes = await fetch(`${baseUrl}/api/customers`, {
                headers: { 'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.mock.sig' }
            });
            assert.equal(inactiveJwtRes.status, 403);
            const inactiveBody = await inactiveJwtRes.json();
            assert.equal(inactiveBody.error?.code, 'ACCOUNT_INACTIVE');

            // 6d. Server-controlled app_metadata.role='admin' IS accepted
            currentMockUser = {
                id: 'auth-app-admin',
                email: 'sysadmin@wishrite.test',
                role: 'authenticated',
                app_metadata: { role: 'admin' },
                user_metadata: {}
            };
            const appAdminRes = await fetch(`${baseUrl}/api/employees`, {
                headers: { 'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.mock.sig' }
            });
            assert.equal(appAdminRes.status, 200, 'Verified server-controlled app_metadata.role=admin should be accepted');
        } finally {
            if (adminClient) adminClient.auth = origAuth;
        }
    });

    it('7. Phase 1B: Creator Admin endpoints & status updates reject forged/arbitrary tokens and preserve Creator ops', async () => {
        const adminToken = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' });
        const managerToken = signEmployeeToken({ user_id: 'MGR00001', role: 'Manager' });
        const creatorToken = 'crt_phase1b_creator_test';

        // Seed minimal isolated local creator store so /api/creator/me can resolve cleanly without hitting external network
        const origStore = fs.existsSync(path.join(ROOT_DIR, 'data/influencers_store.json'))
            ? fs.readFileSync(path.join(ROOT_DIR, 'data/influencers_store.json'), 'utf-8')
            : null;

        const targetCreator = mockTables.influencers[0];
        const targetAcc = mockTables.influencer_accounts[0];
        writeLocalStore({
            influencers: [targetCreator],
            accounts: [targetAcc],
            influencer_accounts: [targetAcc],
            stats: [{ id: 'st-1', influencer_id: targetCreator.influencer_id, total_clicks: 0, total_orders: 0, total_sales: 0, total_earnings: 0, pending_earnings: 0, available_earnings: 0, total_points: 0 }],
            links: [],
            clicks: [],
            attributions: [],
            order_attributions: [],
            wallets: [],
            wallet_transactions: [],
            withdrawals: [],
            payout_methods: [],
            points_accounts: [],
            points_transactions: [],
            campaigns: [],
            content_submissions: [],
            tier_rules: [],
            audit_logs: [],
            rewards: [],
            redemptions: []
        });

        try {
            const creatorAdminEndpoints = [
                ['GET', '/api/admin/creator-wallets'],
                ['GET', '/api/admin/creator-withdrawals'],
                ['GET', '/api/admin/creator-attributions'],
                ['GET', '/api/admin/creator-campaigns'],
                ['GET', '/api/admin/creator-rewards'],
                ['GET', '/api/admin/creator-audit-logs'],
                ['PATCH', `/api/influencers/${targetCreator.influencer_id}/status`]
            ];

            for (const [method, endpoint] of creatorAdminEndpoints) {
                const body = method === 'PATCH' ? JSON.stringify({ status: 'active' }) : undefined;

                // Missing auth -> 401
                const unauth = await fetch(`${baseUrl}${endpoint}`, { method, headers: { 'Content-Type': 'application/json' }, body });
                assert.equal(unauth.status, 401, `Unauthenticated ${method} ${endpoint} must return 401`);

                // Legacy static mock string wrt_inventory_admin_token -> 401
                const legacyMock = await fetch(`${baseUrl}${endpoint}`, {
                    method,
                    headers: { 'Authorization': 'Bearer wrt_inventory_admin_token', 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(legacyMock.status, 401, `Unsigned wrt_inventory_admin_token on ${endpoint} must return 401`);

                // Bearer admin substring -> 401
                const bearerAdmin = await fetch(`${baseUrl}${endpoint}`, {
                    method,
                    headers: { 'Authorization': 'Bearer admin', 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(bearerAdmin.status, 401, `Bearer admin on ${endpoint} must return 401`);

                // Arbitrary headers -> 401
                const arbHeaders = await fetch(`${baseUrl}${endpoint}`, {
                    method,
                    headers: { 'x-admin-key': 'bypass', 'x-admin-token': 'wrt_fake', 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(arbHeaders.status, 401, `Arbitrary x-admin-key/token on ${endpoint} must return 401`);

                // Arbitrary query param -> 401
                const arbQuery = await fetch(`${baseUrl}${endpoint}?admin_secret=123`, {
                    method,
                    headers: { 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(arbQuery.status, 401, `Query admin_secret on ${endpoint} must return 401`);

                // Creator token -> 403
                const crtRes = await fetch(`${baseUrl}${endpoint}`, {
                    method,
                    headers: { 'Authorization': `Bearer ${creatorToken}`, 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(crtRes.status, 403, `Creator token on ${endpoint} must return 403`);

                // Manager token -> 403 (Admin-only)
                const mgrRes = await fetch(`${baseUrl}${endpoint}`, {
                    method,
                    headers: { 'Authorization': `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(mgrRes.status, 403, `Manager token on ${endpoint} must return 403`);

                // Signed Admin token -> 200
                const admRes = await fetch(`${baseUrl}${endpoint}`, {
                    method,
                    headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
                    body
                });
                assert.equal(admRes.status, 200, `Valid signed Admin token on ${endpoint} must return 200`);
            }

            // Preserve legitimate Creator Club authenticated operation (/api/creator/me)
            resetLoginRateLimits();
            const issued = issueCreatorSession(targetAcc, targetCreator);
            const meRes = await fetch(`${baseUrl}/api/creator/me`, {
                headers: { 'Authorization': `Bearer ${issued.token}` }
            });
            assert.equal(meRes.status, 200, 'Authenticated creator /api/creator/me must keep working');
        } finally {
            if (origStore !== null) {
                fs.writeFileSync(path.join(ROOT_DIR, 'data/influencers_store.json'), origStore, 'utf-8');
            }
        }
    });

    it('8. Phase 1B: Protects remaining Inventory routes, Occasion status codes (401 vs 403), and leaves public storefront + webhooks working', async () => {
        const adminToken = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' });
        const managerToken = signEmployeeToken({ user_id: 'MGR00001', role: 'Manager' });
        const agentToken = signEmployeeToken({ user_id: 'AGT00001', role: 'Agent' });

        // 8a. Public storefront GET routes & tracking callbacks & webhook MUST remain accessible without employee auth
        for (const [method, url] of [
            ['GET', '/api/products'],
            ['GET', '/api/products/CHN-0010/images'],
            ['GET', '/api/settings/occasion'],
            ['GET', '/api/occasions'],
            ['GET', '/api/occasions/active'],
            ['GET', '/api/occasions/products'],
            ['GET', '/api/occasions/counts'],
            ['GET', '/api/offers'],
            ['GET', '/api/categories'],
            ['GET', '/api/business-config'],
            ['GET', '/api/public/influencers/public.creator'],
            ['GET', '/api/public/influencers/public.creator/products']
        ]) {
            const res = await fetch(`${baseUrl}${url}`, { method });
            assert.equal(res.status, 200, `Public route ${method} ${url} must remain 200`);
        }

        // Public click tracking works cleanly without auth
        const clickRes = await fetch(`${baseUrl}/api/public/influencers/public.creator/click`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: 'pub-sess-1' })
        });
        assert.equal(clickRes.status, 200);

        // Webhook reaches signature check (400 missing signature) instead of being blocked by employee 401 auth
        const hookRes = await fetch(`${baseUrl}/api/webhooks/razorpay-payouts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'payout.processed' })
        });
        assert.equal(hookRes.status, 400);

        // 8b. Newly protected Inventory & Order endpoints reject unauthenticated calls (401)
        for (const [method, url] of [
            ['POST', '/api/products'],
            ['DELETE', '/api/products/CHN-0010'],
            ['POST', '/api/products/CHN-0010/images'],
            ['GET', '/api/products/1/ai-images/status'],
            ['POST', '/api/products/1/ai-images/generate'],
            ['POST', '/api/generate-product-content'],
            ['GET', '/api/dashboard/summary'],
            ['GET', '/api/influencers'],
            ['POST', '/api/influencers'],
            ['DELETE', '/api/influencers/inf-1111-2222-3333-444444444444'],
            ['POST', '/api/occasions'],
            ['POST', '/api/offers'],
            ['DELETE', '/api/offers/off-1'],
            ['POST', '/api/categories'],
            ['POST', '/api/business-config'],
            ['POST', '/api/orders'],
            ['PATCH', '/api/orders/ORD-1/status']
        ]) {
            const res = await fetch(`${baseUrl}${url}`, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: method === 'GET' || method === 'DELETE' ? undefined : '{}'
            });
            assert.equal(res.status, 401, `Unauthenticated ${method} ${url} must return 401`);
        }

        // 8c. Occasion Settings HTTP status fidelity (401 unauth/invalid vs 403 non-Admin vs 200 Admin)
        const occUnauth = await fetch(`${baseUrl}/api/settings/occasion`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ festive_mode_enabled: true })
        });
        assert.equal(occUnauth.status, 401, 'Unauthenticated PATCH /api/settings/occasion must return 401');

        const occMgr = await fetch(`${baseUrl}/api/settings/occasion`, {
            method: 'PATCH',
            headers: { 'Authorization': `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ festive_mode_enabled: true })
        });
        assert.equal(occMgr.status, 403, 'Manager PATCH /api/settings/occasion must return 403');

        const occAdm = await fetch(`${baseUrl}/api/settings/occasion`, {
            method: 'PATCH',
            headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ festive_mode_enabled: true, selected_occasion_slug: 'diwali' })
        });
        assert.equal(occAdm.status, 200, 'Admin PATCH /api/settings/occasion must return 200');

        // 8d. Preserve Agent / Manager / Admin RBAC distinctions
        const agtDelProd = await fetch(`${baseUrl}/api/products/CHN-0010`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${agentToken}` }
        });
        assert.equal(agtDelProd.status, 403, 'Agent cannot delete products');

        const agtOrder = await fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ grand_total: 100 })
        });
        assert.equal(agtOrder.status, 403, 'Agent cannot create/reconcile /api/orders directly');

        const mgrBiz = await fetch(`${baseUrl}/api/business-config`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ shop_name: 'Test' })
        });
        assert.equal(mgrBiz.status, 403, 'Manager cannot overwrite business config');

        const mgrInfluencers = await fetch(`${baseUrl}/api/influencers`, {
            headers: { 'Authorization': `Bearer ${managerToken}` }
        });
        assert.equal(mgrInfluencers.status, 200, 'Manager can access /api/influencers');

        const agtDashboard = await fetch(`${baseUrl}/api/dashboard/categories`, {
            headers: { 'Authorization': `Bearer ${agentToken}` }
        });
        assert.equal(agtDashboard.status, 200, 'Agent can access /api/dashboard/categories');

        const admBiz = await fetch(`${baseUrl}/api/business-config`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ shop_name: 'WishRite' })
        });
        assert.equal(admBiz.status, 200, 'Admin can update business config');
    });
});
