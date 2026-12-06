// ==============================================================================
// WISHRITE INVENTORY — DYNAMIC PROMO CODE MANAGEMENT TEST SUITE
// Covers all 20 test requirements:
//  1. Admin authentication                 11. Invitation creation
//  2. Unauthorized access rejection        12. Invitation revocation
//  3. Promo creation & validation          13. Duplicate invitation prevention
//  4. Promo editing                        14. Promo analytics
//  5. Promo activation/deactivation        15. Search, filters & sorting
//  6. Public visibility                    16. Pagination
//  7. Invite-only visibility               17. Mobile & Desktop UI structure
//  8. Hidden storefront display            18. Supabase unavailable behaviour
//  9. BINJARATECH configuration (live RO)  19. Existing Occasion Offers regression
// 10. Customer search                      20. Existing Inventory Admin login & nav
//
// Zero writes to production Supabase tables: mutations run against an isolated
// PostgREST fetch mock inside this test suite.
// ==============================================================================

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { app } from '../server.js';
import { signEmployeeToken } from '../backend/auth.js';
import { derivePromoStatus, validateAndNormalizePromoPayload } from '../backend/promo-codes.js';

process.env.INVENTORY_AUTH_SECRET = process.env.INVENTORY_AUTH_SECRET || 'test-inventory-auth-secret-phase1-only';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.join(__dirname, '..');

let server;
let baseUrl = '';
const originalFetch = globalThis.fetch;

const validAdminToken = signEmployeeToken({ user_id: 'DEWR00001', role: 'Admin' });
const validAdminHeaders = {
    'Authorization': `Bearer ${validAdminToken}`,
    'Content-Type': 'application/json'
};

// Strictly isolated mock Supabase datastore (zero production DB calls)
let mockMode = true;
let simulateSupabaseUnavailable = false;
const mockDb = {
    employees: [
        { employee_id: 1, user_id: 'DEWR00001', first_name: 'Deepak', role: 'Admin', is_active: true, pin: '700092' },
        { employee_id: 2, user_id: 'STAFF001', first_name: 'Staff', role: 'Manager', is_active: true }
    ],
    promo_codes: [
        {
            id: 'ded6b715-8a5b-4992-aa0f-28dadbbf4119',
            code: 'BINJARATECH',
            description: 'For Binjaratech on your entire WishRite order.',
            visibility: 'public',
            show_in_storefront: false,
            scope: 'all',
            occasion_slug: null,
            eligible_categories: [],
            eligible_product_codes: [],
            eligible_collection: null,
            discount_type: 'percentage',
            discount_value: 20,
            maximum_discount: null,
            minimum_order_value: 0,
            first_order_only: false,
            start_date: null,
            end_date: null,
            usage_limit: null,
            per_customer_limit: 10,
            is_active: true,
            created_at: '2026-12-03T17:39:47.746908+00:00',
            updated_at: '2026-12-04T05:42:08.581752+00:00'
        },
        {
            id: '4616f28e-f562-49e5-98e0-44679ca60986',
            code: 'WELCOME10',
            description: 'Welcome 10% off first order',
            visibility: 'public',
            show_in_storefront: true,
            scope: 'all',
            occasion_slug: null,
            eligible_categories: [],
            eligible_product_codes: [],
            eligible_collection: null,
            discount_type: 'percentage',
            discount_value: 10,
            maximum_discount: 500,
            minimum_order_value: 0,
            first_order_only: true,
            start_date: null,
            end_date: null,
            usage_limit: null,
            per_customer_limit: 1,
            is_active: true,
            created_at: '2026-12-03T17:39:47.746908+00:00',
            updated_at: '2026-12-03T17:39:47.746908+00:00'
        }
    ],
    promo_code_invites: [],
    promo_code_usages: [
        {
            id: 'u1',
            promo_code_id: 'ded6b715-8a5b-4992-aa0f-28dadbbf4119',
            customer_id: 'c1111111-1111-1111-1111-111111111111',
            order_id: 'o1111111-1111-1111-1111-111111111111',
            promo_code: 'BINJARATECH',
            customer_email: 'ananya@example.com',
            customer_phone: '9876543210',
            discount_amount: 400,
            status: 'redeemed',
            reserved_at: '2026-12-04T06:00:00Z',
            redeemed_at: '2026-12-04T06:05:00Z',
            released_at: null
        },
        {
            id: 'u2',
            promo_code_id: 'ded6b715-8a5b-4992-aa0f-28dadbbf4119',
            customer_id: 'c2222222-2222-2222-2222-222222222222',
            order_id: null,
            promo_code: 'BINJARATECH',
            customer_email: 'rohan@example.com',
            customer_phone: '9876543211',
            discount_amount: 250,
            status: 'reserved',
            reserved_at: '2026-12-04T07:00:00Z',
            redeemed_at: null,
            released_at: null
        },
        {
            id: 'u3',
            promo_code_id: 'ded6b715-8a5b-4992-aa0f-28dadbbf4119',
            customer_id: 'c3333333-3333-3333-3333-333333333333',
            order_id: null,
            promo_code: 'BINJARATECH',
            customer_email: 'meera@example.com',
            customer_phone: '9876543212',
            discount_amount: 999,
            status: 'released',
            reserved_at: '2026-12-04T05:00:00Z',
            redeemed_at: null,
            released_at: '2026-12-04T05:15:00Z'
        }
    ],
    customers: [
        {
            id: 'c1111111-1111-1111-1111-111111111111',
            customer_name: 'Ananya Sharma',
            customer_email: 'ananya@example.com',
            customer_phone: '9876543210',
            total_purchased_amount: 5500,
            created_at: '2026-11-01T10:00:00Z'
        },
        {
            id: 'c2222222-2222-2222-2222-222222222222',
            customer_name: 'Rohan Verma',
            customer_email: 'rohan@example.com',
            customer_phone: '9876543211',
            total_purchased_amount: 1200,
            created_at: '2026-11-02T10:00:00Z'
        }
    ],
    orders: [
        {
            id: 'o1111111-1111-1111-1111-111111111111',
            order_number: 'WR-ORD-1001',
            customer_name: 'Ananya Sharma',
            customer_email: 'ananya@example.com',
            customer_phone: '9876543210',
            grand_total: 1600,
            promo_code_id: 'ded6b715-8a5b-4992-aa0f-28dadbbf4119',
            promo_discount_amount: 400,
            order_status: 'paid',
            payment_status: 'paid',
            created_at: '2026-12-04T06:05:00Z'
        }
    ],
    inventory: [
        { product_code: 'CHN-0010', product_name: 'Silver Chain', category: 'Chain', catalog_type: 'silver_jewellery' },
        { product_code: 'RNG-0001', product_name: 'Royal Ring', category: 'Ring', catalog_type: 'silver_jewellery' }
    ],
    business_config: [
        { id: 1, categories: [{ name: 'Chain', prefix: 'CHN' }, { name: 'Ring', prefix: 'RNG' }] }
    ],
    occasion_offers: []
};

function matchesFilters(row, searchParams) {
    for (const [k, v] of searchParams.entries()) {
        if (['select', 'order', 'limit'].includes(k)) continue;
        if (k === 'or') {
            const inner = v.replace(/^\(/, '').replace(/\)$/, '');
            const parts = inner.split(',');
            const anyMatch = parts.some(p => {
                const m = p.match(/^([^.]+)\.ilike\.\*(.+)\*$/i);
                if (!m) return false;
                return String(row[m[1]] || '').toLowerCase().includes(m[2].toLowerCase());
            });
            if (!anyMatch) return false;
            continue;
        }
        if (v === 'is.null') {
            if (row[k] !== null && row[k] !== undefined) return false;
        } else if (v.startsWith('eq.')) {
            if (String(row[k]) !== v.slice(3)) return false;
        } else if (v.startsWith('neq.')) {
            if (String(row[k]) === v.slice(4)) return false;
        } else if (v.startsWith('in.(') && v.endsWith(')')) {
            const list = v.slice(4, -1).split(',');
            if (!list.includes(String(row[k]))) return false;
        }
    }
    return true;
}

function makeJsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

function installFetchMock() {
    globalThis.fetch = async (input, init = {}) => {
        const urlStr = typeof input === 'string' ? input : input.url;
        if (urlStr.includes('/rest/v1/') && mockMode) {
            const u = new URL(urlStr);
            const table = u.pathname.split('/rest/v1/')[1].split('/')[0];
            if (simulateSupabaseUnavailable && table.startsWith('promo_')) {
                return makeJsonResponse({ message: 'Service Unavailable', code: '503' }, 503);
            }
            const method = (init.method || 'GET').toUpperCase();
            const rows = mockDb[table] || [];

            if (method === 'GET') {
                let result = rows.filter(r => matchesFilters(r, u.searchParams));
                const lim = parseInt(u.searchParams.get('limit') || '0', 10);
                if (lim > 0) result = result.slice(0, lim);
                return makeJsonResponse(result, 200);
            }

            if (method === 'POST') {
                const body = JSON.parse(init.body || '{}');
                const items = Array.isArray(body) ? body : [body];
                const inserted = items.map(item => {
                    const row = { id: item.id || randomUUID(), ...item };
                    rows.push(row);
                    return row;
                });
                return makeJsonResponse(inserted, 201);
            }

            if (method === 'PATCH') {
                const body = JSON.parse(init.body || '{}');
                const updated = [];
                for (let i = 0; i < rows.length; i++) {
                    if (matchesFilters(rows[i], u.searchParams)) {
                        rows[i] = { ...rows[i], ...body };
                        updated.push(rows[i]);
                    }
                }
                return makeJsonResponse(updated, 200);
            }

            if (method === 'DELETE') {
                mockDb[table] = rows.filter(r => !matchesFilters(r, u.searchParams));
                return makeJsonResponse([], 200);
            }
        }
        return originalFetch(input, init);
    };
}

before(async () => {
    installFetchMock();
    await new Promise((resolve) => {
        server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            baseUrl = `http://127.0.0.1:${port}`;
            resolve();
        });
    });
});

after(async () => {
    globalThis.fetch = originalFetch;
    if (server) {
        await new Promise(resolve => server.close(resolve));
    }
});

describe('WISHRITE DYNAMIC PROMO CODE MANAGEMENT SUITE', () => {

    it('9. Reads BINJARATECH configuration cleanly without modifying record attributes', async () => {
        mockMode = true;
        const res = await fetch(`${baseUrl}/api/admin/promo-codes?search=BINJARATECH`, {
            method: 'GET',
            headers: validAdminHeaders
        });
        assert.equal(res.status, 200, 'Verified admin can read promo codes');
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.schema_capabilities?.has_show_in_storefront, true, 'show_in_storefront capability reported');

        const binja = (body.data || []).find(p => p.code === 'BINJARATECH');
        assert.ok(binja, 'BINJARATECH must exist in promo_codes');
        assert.equal(binja.visibility, 'public');
        assert.equal(binja.show_in_storefront, false);
        assert.equal(binja.discount_type, 'percentage');
        assert.equal(Number(binja.discount_value), 20);
        assert.equal(Number(binja.minimum_order_value), 0);
        assert.equal(binja.first_order_only, false);
        assert.equal(binja.is_active, true);
        assert.equal(Number(binja.per_customer_limit), 10);
    });

    it('1 & 2. Admin authentication succeeds and rejects all unauthorized vectors', async () => {
        mockMode = true;

        // Missing Authorization header -> 401
        const noAuth = await fetch(`${baseUrl}/api/admin/promo-codes`);
        assert.equal(noAuth.status, 401);

        // Arbitrary string "Bearer admin" -> rejected (403)
        const fakeAdmin = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': 'Bearer admin' }
        });
        assert.ok([401, 403].includes(fakeAdmin.status));

        // Forged "Bearer wrt_fake" -> rejected
        const wrtFake = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': 'Bearer wrt_fake' }
        });
        assert.ok([401, 403].includes(wrtFake.status));

        // Creator token -> 403
        const creatorRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            method: 'POST',
            headers: { 'Authorization': 'Bearer crt_some_creator_token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: 'HACK10', discount_type: 'percentage', discount_value: 10 })
        });
        assert.equal(creatorRes.status, 403);

        // Unsigned legacy token forged with known Admin user_id -> rejected (401)
        const unsignedForgedAdmin = 'wrt_' + Buffer.from(`DEWR00001:${Date.now()}`).toString('base64');
        const unsignedRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${unsignedForgedAdmin}` }
        });
        assert.equal(unsignedRes.status, 401);

        // Non-admin employee (Manager) signed token -> 403
        const managerToken = signEmployeeToken({ user_id: 'STAFF001', role: 'Manager' });
        const managerRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            headers: { 'Authorization': `Bearer ${managerToken}` }
        });
        assert.equal(managerRes.status, 403);

        // Arbitrary headers / query params without valid token -> 401
        const headerSpoof = await fetch(`${baseUrl}/api/admin/promo-codes?admin_secret=123`, {
            headers: { 'x-admin-key': 'secret', 'X-User-Role': 'Admin' }
        });
        assert.equal(headerSpoof.status, 401);

        // Valid verified admin token -> 200
        const okRes = await fetch(`${baseUrl}/api/admin/promo-codes`, { headers: validAdminHeaders });
        assert.equal(okRes.status, 200);
    });

    it('3, 6, 7 & 8. Promo creation, validation, public/invite_only/hidden storefront display', async () => {
        mockMode = true;

        // Validation: percentage > 100 rejected
        const badPct = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({ code: 'over100', discount_type: 'percentage', discount_value: 150 })
        });
        assert.equal(badPct.status, 400);

        // Validation: invalid date range rejected
        const badDate = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({
                code: 'BADDATE',
                discount_type: 'fixed_amount',
                discount_value: 100,
                start_date: '2026-12-20T00:00:00Z',
                end_date: '2026-12-10T00:00:00Z'
            })
        });
        assert.equal(badDate.status, 400);

        // Validation: duplicate code rejected (409)
        const dupRes = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({ code: 'binjaratech', discount_type: 'percentage', discount_value: 10 })
        });
        assert.equal(dupRes.status, 409);

        // Create Public Hidden promo (trimmed & uppercased automatically)
        const createHidden = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({
                code: '  vip_silver_25  ',
                description: 'Hidden manual promo',
                visibility: 'public',
                show_in_storefront: false,
                discount_type: 'fixed_amount',
                discount_value: 250,
                minimum_order_value: 1500,
                scope: 'categories',
                eligible_categories: ['Ring'],
                usage_limit: 50,
                per_customer_limit: 2,
                is_active: true
            })
        });
        assert.equal(createHidden.status, 201);
        const hiddenBody = await createHidden.json();
        assert.equal(hiddenBody.data.code, 'VIP_SILVER_25');
        assert.equal(hiddenBody.data.visibility, 'public');
        assert.equal(hiddenBody.data.show_in_storefront, false);
        assert.equal(hiddenBody.data.derived_status, 'Active');

        // Create Invite-Only Free Shipping promo
        const createInviteOnly = await fetch(`${baseUrl}/api/admin/promo-codes`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({
                code: 'INVITESHIP',
                description: 'Free shipping for invited VIPs',
                visibility: 'invite_only',
                show_in_storefront: false,
                discount_type: 'free_shipping',
                discount_value: 0,
                scope: 'products',
                eligible_product_codes: ['CHN-0010'],
                is_active: true
            })
        });
        assert.equal(createInviteOnly.status, 201);
        const invBody = await createInviteOnly.json();
        assert.equal(invBody.data.visibility, 'invite_only');
        assert.equal(invBody.data.discount_type, 'free_shipping');
    });

    it('4 & 5. Promo editing and activation/deactivation status transitions', async () => {
        mockMode = true;
        const vip = mockDb.promo_codes.find(p => p.code === 'VIP_SILVER_25');
        assert.ok(vip);

        // Edit description and discount value
        const editRes = await fetch(`${baseUrl}/api/admin/promo-codes/${vip.id}`, {
            method: 'PATCH',
            headers: validAdminHeaders,
            body: JSON.stringify({
                description: 'Updated VIP discount',
                discount_value: 300
            })
        });
        assert.equal(editRes.status, 200);
        const editBody = await editRes.json();
        assert.equal(editBody.data.description, 'Updated VIP discount');
        assert.equal(editBody.data.discount_value, 300);
        assert.equal(editBody.data.show_in_storefront, false, 'Unmodified fields preserved');

        // Deactivate -> derived_status becomes Disabled
        const disableRes = await fetch(`${baseUrl}/api/admin/promo-codes/${vip.id}/status`, {
            method: 'PATCH',
            headers: validAdminHeaders,
            body: JSON.stringify({ is_active: false })
        });
        assert.equal(disableRes.status, 200);
        const disBody = await disableRes.json();
        assert.equal(disBody.data.is_active, false);
        assert.equal(disBody.data.derived_status, 'Disabled');

        // Re-activate -> derived_status becomes Active
        const enableRes = await fetch(`${baseUrl}/api/admin/promo-codes/${vip.id}/status`, {
            method: 'PATCH',
            headers: validAdminHeaders,
            body: JSON.stringify({ is_active: true })
        });
        assert.equal(enableRes.status, 200);
        const enBody = await enableRes.json();
        assert.equal(enBody.data.is_active, true);
        assert.equal(enBody.data.derived_status, 'Active');

        // Derived status unit assertions (Scheduled, Expired, Usage Limit Reached)
        const now = Date.now();
        assert.equal(derivePromoStatus({ code: 'FUT', is_active: true, start_date: new Date(now + 86400000).toISOString() }, 0, now), 'Scheduled');
        assert.equal(derivePromoStatus({ code: 'EXP', is_active: true, end_date: new Date(now - 86400000).toISOString() }, 0, now), 'Expired');
        assert.equal(derivePromoStatus({ code: 'LIM', is_active: true, usage_limit: 5 }, 5, now), 'Usage Limit Reached');
    });

    it('10, 11, 12 & 13. Customer search, invite creation, duplicate prevention & revocation', async () => {
        mockMode = true;
        const invitePromo = mockDb.promo_codes.find(p => p.code === 'INVITESHIP');
        assert.ok(invitePromo);

        // Unauthorized customer search rejected
        const unauthCust = await fetch(`${baseUrl}/api/admin/promo-codes/customers?search=Ananya`);
        assert.equal(unauthCust.status, 401);

        // Authorized customer search returns match
        const custRes = await fetch(`${baseUrl}/api/admin/promo-codes/customers?search=Ananya`, {
            headers: validAdminHeaders
        });
        assert.equal(custRes.status, 200);
        const custBody = await custRes.json();
        assert.equal(custBody.data.length, 1);
        const ananyaId = custBody.data[0].id;

        // Add invitation
        const invCreate = await fetch(`${baseUrl}/api/admin/promo-codes/${invitePromo.id}/invites`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({ customer_ids: [ananyaId] })
        });
        assert.equal(invCreate.status, 201);

        // Duplicate invitation prevented (409 DUPLICATE_INVITE)
        const dupInv = await fetch(`${baseUrl}/api/admin/promo-codes/${invitePromo.id}/invites`, {
            method: 'POST',
            headers: validAdminHeaders,
            body: JSON.stringify({ customer_ids: [ananyaId] })
        });
        assert.equal(dupInv.status, 409);
        const dupBody = await dupInv.json();
        assert.equal(dupBody.error?.code, 'DUPLICATE_INVITE');

        // List invites
        const invList = await fetch(`${baseUrl}/api/admin/promo-codes/${invitePromo.id}/invites`, {
            headers: validAdminHeaders
        });
        assert.equal(invList.status, 200);
        const invListBody = await invList.json();
        assert.equal(invListBody.active_count, 1);
        assert.equal(invListBody.data[0].customer_name, 'Ananya Sharma');

        // Revoke invitation
        const revokeRes = await fetch(`${baseUrl}/api/admin/promo-codes/${invitePromo.id}/invites/${ananyaId}`, {
            method: 'DELETE',
            headers: validAdminHeaders
        });
        assert.equal(revokeRes.status, 200);

        const invAfter = await fetch(`${baseUrl}/api/admin/promo-codes/${invitePromo.id}/invites`, {
            headers: validAdminHeaders
        });
        const invAfterBody = await invAfter.json();
        assert.equal(invAfterBody.active_count, 0);
        assert.ok(invAfterBody.data[0].revoked_at, 'Revocation timestamp recorded');
    });

    it('14. Promo analytics computes reserved, redeemed, released (excluded from redemptions) & rates', async () => {
        mockMode = true;
        const binjaId = 'ded6b715-8a5b-4992-aa0f-28dadbbf4119';
        const res = await fetch(`${baseUrl}/api/admin/promo-codes/${binjaId}/analytics`, {
            headers: validAdminHeaders
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.metrics.total_reservations, 1);
        assert.equal(body.metrics.total_redeemed, 1);
        assert.equal(body.metrics.total_released, 1);
        assert.equal(body.metrics.total_discount_given, 400, 'Released usage discount (999) must NOT be counted');
        assert.equal(body.metrics.unique_customers, 1);
        assert.equal(body.metrics.orders_using_code, 1);
        assert.equal(body.metrics.redemption_rate, 33.3);
        assert.equal(body.usages.length, 3);
        assert.equal(body.usages[0].order_number || body.usages.find(u => u.status === 'redeemed').order_number, 'WR-ORD-1001');
    });

    it('15 & 16. Search, filters, sorting, and pagination work accurately', async () => {
        mockMode = true;

        // Filter hidden storefront promos
        const hiddenRes = await fetch(`${baseUrl}/api/admin/promo-codes?show_in_storefront=false`, {
            headers: validAdminHeaders
        });
        const hiddenBody = await hiddenRes.json();
        assert.ok(hiddenBody.data.every(p => p.show_in_storefront === false));
        assert.ok(hiddenBody.data.some(p => p.code === 'BINJARATECH'));

        // Filter visibility = invite_only
        const invOnlyRes = await fetch(`${baseUrl}/api/admin/promo-codes?visibility=invite_only`, {
            headers: validAdminHeaders
        });
        const invOnlyBody = await invOnlyRes.json();
        assert.ok(invOnlyBody.data.every(p => p.visibility === 'invite_only'));

        // Sort by discount_value desc & paginate limit=2
        const page1Res = await fetch(`${baseUrl}/api/admin/promo-codes?sort_by=discount_value&sort_dir=desc&page=1&limit=2`, {
            headers: validAdminHeaders
        });
        const page1Body = await page1Res.json();
        assert.equal(page1Body.data.length, 2);
        assert.equal(page1Body.pagination.page, 1);
        assert.ok(page1Body.pagination.total >= 4);
        assert.ok(page1Body.pagination.total_pages >= 2);
        assert.ok(Number(page1Body.data[0].discount_value) >= Number(page1Body.data[1].discount_value));

        const page2Res = await fetch(`${baseUrl}/api/admin/promo-codes?sort_by=discount_value&sort_dir=desc&page=2&limit=2`, {
            headers: validAdminHeaders
        });
        const page2Body = await page2Res.json();
        assert.ok(page2Body.data.length >= 1);
        assert.notEqual(page1Body.data[0].id, page2Body.data[0].id);
    });

    it('18. Supabase unavailable returns clear 503 error with zero in-memory fallback', async () => {
        mockMode = true;
        simulateSupabaseUnavailable = true;
        try {
            const res = await fetch(`${baseUrl}/api/admin/promo-codes`, {
                headers: validAdminHeaders
            });
            assert.equal(res.status, 503);
            const body = await res.json();
            assert.equal(body.success, false);
            assert.equal(body.error?.code, 'DATABASE_UNAVAILABLE');
        } finally {
            simulateSupabaseUnavailable = false;
        }
    });

    it('17, 19 & 20. Mobile/Desktop UI, Occasion Offers regression & Admin login/navigation', async () => {
        mockMode = true;

        // 19. Occasion offers route works independently without alteration
        const offersRes = await fetch(`${baseUrl}/api/offers`);
        assert.equal(offersRes.status, 200);
        const offersBody = await offersRes.json();
        assert.equal(offersBody.success, true);

        // 20. Inventory employee login works with DEWR00001
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: 'DEWR00001', pin: '700092' })
        });
        assert.equal(loginRes.status, 200);
        const loginBody = await loginRes.json();
        assert.equal(loginBody.success, true);
        assert.ok(loginBody.data.token.startsWith('wrt_'));
        assert.equal(loginBody.data.user.role, 'Admin');

        // 17. Verify responsive UI containers, sidebar navigation & modal hooks in index.html + js/promo-codes.js
        const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf-8');
        const promoJs = fs.readFileSync(path.join(ROOT_DIR, 'js/promo-codes.js'), 'utf-8');

        assert.ok(html.includes('id="nav-promo-codes"'), 'Sidebar Promo Codes button must exist');
        assert.ok(html.includes('id="promo-codes"'), 'Promo Codes page view must exist');
        assert.ok(html.includes('id="promo-codes-mobile-list"'), 'Mobile card listing container must exist');
        assert.ok(html.includes('class="md:hidden space-y-3"'), 'Mobile breakpoint class applied');
        assert.ok(html.includes('id="promo-form-modal"'), 'Create/Edit promo modal must exist');
        assert.ok(html.includes('id="promo-invites-modal"'), 'Promo invites modal must exist');
        assert.ok(html.includes('id="promo-analytics-modal"'), 'Promo analytics modal must exist');
        assert.ok(html.includes("if (targetId === 'promo-codes'"), 'Navigation handler hooks promo-codes view');
        assert.ok(promoJs.includes('loadPromoCodesDashboard') && promoJs.includes('openPromoAnalyticsModal'));

        // Payload validation sanity check (non-negative min order & positive usage limit)
        const badMinOrder = validateAndNormalizePromoPayload({
            code: 'TESTNEG',
            discount_type: 'percentage',
            discount_value: 10,
            minimum_order_value: -50
        });
        assert.equal(badMinOrder.valid, false);
    });
});
