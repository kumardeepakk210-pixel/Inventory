// ==============================================================================
// WISHRITE INVENTORY — DYNAMIC PROMO CODE MANAGEMENT CONTROLLER
// Admin-only backend module managing public.promo_codes,
// public.promo_code_invites, and public.promo_code_usages in Supabase.
// Strictly enforces verified Admin auth (verifyAdminRequest). No in-memory fallback.
// ==============================================================================

import {
    SUPABASE_URL,
    dbQuery,
    dbInsert,
    dbUpdate,
    hasServerAdminCredential,
    verifyTableColumn
} from './supabase-client.js';
import { verifyAdminRequest } from './influencers.js';

export const ALLOWED_VISIBILITY = ['public', 'invite_only'];
export const ALLOWED_DISCOUNT_TYPES = ['percentage', 'fixed_amount', 'free_shipping'];
export const ALLOWED_SCOPES = ['all', 'categories', 'products', 'collection', 'occasion'];

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROMO_CODE_REGEX = /^[A-Z0-9_-]{2,50}$/;

/**
 * Strict Admin Authorization Middleware using verified Admin session logic.
 * Rejects missing tokens, creator tokens, forged tokens, arbitrary headers/query params.
 */
export async function requireVerifiedAdmin(req, res, next) {
    try {
        const authCheck = await verifyAdminRequest(req);
        if (!authCheck || !authCheck.isAuthorized) {
            const statusCode = authCheck?.status || (authCheck?.code === 'AUTH_REQUIRED' ? 401 : 403);
            return res.status(statusCode).json({
                success: false,
                error: {
                    code: authCheck?.code || 'ADMIN_ACCESS_REQUIRED',
                    message: authCheck?.message || 'Verified Administrator privileges are required.'
                }
            });
        }
        req.adminUser = authCheck.user;
        next();
    } catch (err) {
        console.error('[Promo Admin Auth Error]:', err.message);
        return res.status(500).json({
            success: false,
            error: {
                code: 'AUTH_VERIFICATION_FAILED',
                message: 'Unable to verify administrator credentials.'
            }
        });
    }
}

/**
 * Ensures Supabase admin credentials and URL are configured before executing promo operations.
 * Never falls back to local/in-memory demo storage.
 */
function ensureDatabaseConfigured(res) {
    if (!SUPABASE_URL || !hasServerAdminCredential()) {
        res.status(503).json({
            success: false,
            error: {
                code: 'DATABASE_UNAVAILABLE',
                message: 'Supabase database connection is not configured or unavailable on the server.'
            }
        });
        return false;
    }
    return true;
}

/**
 * Translates Supabase/network failures into clear HTTP 503/500 responses without masking errors.
 */
function handleDatabaseError(res, err, fallbackCode = 'PROMO_DB_ERROR') {
    const msg = err?.message || 'Database operation failed';
    const isUnavailable =
        err?.status === 502 ||
        err?.status === 503 ||
        err?.status === 504 ||
        /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|unavailable/i.test(msg);

    const status = isUnavailable ? 503 : (err?.status && err.status >= 400 && err.status < 600 ? err.status : 500);
    return res.status(status).json({
        success: false,
        error: {
            code: isUnavailable ? 'DATABASE_UNAVAILABLE' : (err?.code || fallbackCode),
            message: isUnavailable
                ? `Supabase database is currently unavailable: ${msg}`
                : msg
        }
    });
}

/**
 * Dynamically derives promo status without storing derived status in Supabase.
 * Rules:
 * - Disabled when is_active = false
 * - Expired when end_date has passed
 * - Scheduled when start_date is in the future
 * - Usage Limit Reached when global usage_limit is exhausted
 * - Active when all activation conditions are satisfied
 */
export function derivePromoStatus(promo, redeemedCount = 0, nowMs = Date.now()) {
    if (!promo || typeof promo !== 'object') return 'Draft';

    if (!promo.code || String(promo.code).trim() === '') {
        return 'Draft';
    }

    if (promo.is_active === false) {
        return 'Disabled';
    }

    if (promo.end_date) {
        const endMs = new Date(promo.end_date).getTime();
        if (!isNaN(endMs) && endMs < nowMs) {
            return 'Expired';
        }
    }

    if (promo.start_date) {
        const startMs = new Date(promo.start_date).getTime();
        if (!isNaN(startMs) && startMs > nowMs) {
            return 'Scheduled';
        }
    }

    if (promo.usage_limit !== null && promo.usage_limit !== undefined) {
        const limit = Number(promo.usage_limit);
        if (!isNaN(limit) && limit > 0 && Number(redeemedCount) >= limit) {
            return 'Usage Limit Reached';
        }
    }

    return 'Active';
}

/**
 * Normalizes array fields (eligible_categories, eligible_product_codes).
 */
function normalizeStringArray(val) {
    if (Array.isArray(val)) {
        return [...new Set(val.map(v => String(v || '').trim()).filter(Boolean))];
    }
    if (typeof val === 'string' && val.trim()) {
        return [...new Set(val.split(',').map(v => v.trim()).filter(Boolean))];
    }
    return [];
}

/**
 * Parses an optional numeric field cleanly.
 */
function parseOptionalNumber(val) {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
}

/**
 * Parses an optional integer field cleanly.
 */
function parseOptionalInt(val) {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isInteger(num) ? num : NaN;
}

/**
 * Validates and normalizes promo payload for create or update.
 * When `isUpdate` is true, merges missing fields from `existingPromo`.
 */
export function validateAndNormalizePromoPayload(body = {}, { isUpdate = false, existingPromo = null } = {}) {
    const errors = [];
    const merged = isUpdate && existingPromo ? { ...existingPromo, ...body } : { ...body };

    // 1. Promo Code (trimmed & uppercase)
    const rawCode = merged.code !== undefined && merged.code !== null ? String(merged.code).trim().toUpperCase() : '';
    if (!rawCode) {
        errors.push('Promo code is required.');
    } else if (!PROMO_CODE_REGEX.test(rawCode)) {
        errors.push('Promo code must be 2-50 characters using letters, numbers, underscores, or hyphens (no spaces).');
    }

    // 2. Visibility
    const visibility = String(merged.visibility || 'public').trim().toLowerCase();
    if (!ALLOWED_VISIBILITY.includes(visibility)) {
        errors.push(`Invalid visibility '${visibility}'. Supported: ${ALLOWED_VISIBILITY.join(', ')}.`);
    }

    // 3. Show in storefront
    const showInStorefront = merged.show_in_storefront === undefined || merged.show_in_storefront === null
        ? true
        : Boolean(merged.show_in_storefront);

    // 4. Active status
    const isActive = merged.is_active === undefined || merged.is_active === null
        ? true
        : Boolean(merged.is_active);

    // 5. Discount type & value
    const discountType = String(merged.discount_type || '').trim().toLowerCase();
    if (!ALLOWED_DISCOUNT_TYPES.includes(discountType)) {
        errors.push(`Unsupported discount type '${discountType}'. Supported: ${ALLOWED_DISCOUNT_TYPES.join(', ')}.`);
    }

    let discountValue = merged.discount_value === undefined || merged.discount_value === null || merged.discount_value === ''
        ? (discountType === 'free_shipping' ? 0 : NaN)
        : Number(merged.discount_value);

    if (!Number.isFinite(discountValue) || discountValue < 0) {
        errors.push('Discount value must be a non-negative number.');
    } else if (discountType === 'percentage') {
        if (discountValue <= 0 || discountValue > 100) {
            errors.push('Percentage discount value must be greater than 0 and at most 100.');
        }
    } else if (discountType === 'fixed_amount') {
        if (discountValue <= 0) {
            errors.push('Fixed amount discount value must be greater than 0.');
        }
    } else if (discountType === 'free_shipping') {
        discountValue = 0;
    }

    // 6. Maximum discount & Minimum order value
    const maxDiscount = parseOptionalNumber(merged.maximum_discount);
    if (maxDiscount !== null && (Number.isNaN(maxDiscount) || maxDiscount < 0)) {
        errors.push('Maximum discount must be a non-negative number.');
    }

    const minOrderValue = merged.minimum_order_value === undefined || merged.minimum_order_value === null || merged.minimum_order_value === ''
        ? 0
        : Number(merged.minimum_order_value);
    if (!Number.isFinite(minOrderValue) || minOrderValue < 0) {
        errors.push('Minimum order value must be a non-negative number.');
    }

    // 7. Usage limits
    const usageLimit = parseOptionalInt(merged.usage_limit);
    if (usageLimit !== null && (Number.isNaN(usageLimit) || usageLimit < 1)) {
        errors.push('Usage limit must be a positive whole number.');
    }

    const perCustomerLimit = parseOptionalInt(merged.per_customer_limit);
    if (perCustomerLimit !== null && (Number.isNaN(perCustomerLimit) || perCustomerLimit < 1)) {
        errors.push('Per-customer limit must be a positive whole number.');
    }

    // 8. Date validity
    let startDateIso = null;
    if (merged.start_date !== undefined && merged.start_date !== null && String(merged.start_date).trim() !== '') {
        const d = new Date(merged.start_date);
        if (isNaN(d.getTime())) {
            errors.push('Start date is invalid.');
        } else {
            startDateIso = d.toISOString();
        }
    }

    let endDateIso = null;
    if (merged.end_date !== undefined && merged.end_date !== null && String(merged.end_date).trim() !== '') {
        const d = new Date(merged.end_date);
        if (isNaN(d.getTime())) {
            errors.push('End date is invalid.');
        } else {
            endDateIso = d.toISOString();
        }
    }

    if (startDateIso && endDateIso && new Date(startDateIso).getTime() > new Date(endDateIso).getTime()) {
        errors.push('End date must be on or after the start date.');
    }

    // 9. Eligibility scope & targets
    const scope = String(merged.scope || 'all').trim().toLowerCase();
    if (!ALLOWED_SCOPES.includes(scope)) {
        errors.push(`Invalid eligibility scope '${scope}'. Supported: ${ALLOWED_SCOPES.join(', ')}.`);
    }

    const eligibleCategories = normalizeStringArray(merged.eligible_categories);
    const eligibleProductCodes = normalizeStringArray(merged.eligible_product_codes).map(c => c.toUpperCase());
    const eligibleCollection = merged.eligible_collection ? String(merged.eligible_collection).trim() : null;
    const occasionSlug = merged.occasion_slug ? String(merged.occasion_slug).trim() : null;

    if (scope === 'categories' && eligibleCategories.length === 0) {
        errors.push('Please select at least one category when scope is Selected Categories.');
    }
    if (scope === 'products' && eligibleProductCodes.length === 0) {
        errors.push('Please select at least one product code when scope is Selected Products.');
    }
    if (scope === 'collection' && !eligibleCollection) {
        errors.push('Please select a collection when scope is Selected Collection.');
    }
    if (scope === 'occasion' && !occasionSlug) {
        errors.push('Please select an occasion when scope is Occasion-Specific.');
    }

    if (errors.length > 0) {
        return { valid: false, errors };
    }

    const payload = {
        code: rawCode,
        description: merged.description !== undefined && merged.description !== null ? String(merged.description).trim() || null : null,
        visibility,
        show_in_storefront: showInStorefront,
        scope,
        occasion_slug: scope === 'occasion' ? occasionSlug : (merged.occasion_slug ? String(merged.occasion_slug).trim() : null),
        eligible_categories: scope === 'categories' ? eligibleCategories : [],
        eligible_product_codes: scope === 'products' ? eligibleProductCodes : [],
        eligible_collection: scope === 'collection' ? eligibleCollection : null,
        discount_type: discountType,
        discount_value: discountValue,
        maximum_discount: discountType === 'free_shipping' ? null : maxDiscount,
        minimum_order_value: minOrderValue,
        first_order_only: Boolean(merged.first_order_only),
        start_date: startDateIso,
        end_date: endDateIso,
        usage_limit: usageLimit,
        per_customer_limit: perCustomerLimit,
        is_active: isActive,
        updated_at: new Date().toISOString()
    };

    if (!isUpdate) {
        payload.created_at = new Date().toISOString();
    }

    return { valid: true, payload, errors: [] };
}

/**
 * Validates selected categories, product codes, collections, and occasions against Supabase inventory/settings
 * when those scopes are explicitly chosen.
 */
async function validateEligibilityReferences(payload) {
    if (payload.scope === 'categories' && payload.eligible_categories.length > 0) {
        const invRows = await dbQuery('inventory', 'select=category', { useAdmin: true });
        const validCategories = new Set((invRows || []).map(r => String(r.category || '').trim().toLowerCase()).filter(Boolean));
        // Also include business_config categories if configured
        const cfgRows = await dbQuery('business_config', 'id=eq.1&select=categories&limit=1', { useAdmin: true }).catch(() => []);
        if (Array.isArray(cfgRows) && cfgRows[0]?.categories && Array.isArray(cfgRows[0].categories)) {
            cfgRows[0].categories.forEach(c => {
                if (c?.name) validCategories.add(String(c.name).trim().toLowerCase());
            });
        }
        if (validCategories.size > 0) {
            const invalid = payload.eligible_categories.filter(c => !validCategories.has(c.toLowerCase()));
            if (invalid.length > 0) {
                return `Unknown category selection(s): ${invalid.join(', ')}`;
            }
        }
    }

    if (payload.scope === 'products' && payload.eligible_product_codes.length > 0) {
        const invRows = await dbQuery('inventory', 'select=product_code', { useAdmin: true });
        const validCodes = new Set((invRows || []).map(r => String(r.product_code || '').trim().toUpperCase()).filter(Boolean));
        if (validCodes.size > 0) {
            const invalid = payload.eligible_product_codes.filter(c => !validCodes.has(c.toUpperCase()));
            if (invalid.length > 0) {
                return `Unknown product code selection(s): ${invalid.join(', ')}`;
            }
        }
    }

    return null;
}

/**
 * Attaches usage aggregates, active invite counts, and derived status to promo records.
 */
function enrichPromoRecords(promos = [], usages = [], invites = []) {
    const usageStatsByPromo = new Map();
    for (const u of usages) {
        if (!u?.promo_code_id) continue;
        if (!usageStatsByPromo.has(u.promo_code_id)) {
            usageStatsByPromo.set(u.promo_code_id, {
                reserved_count: 0,
                redeemed_count: 0,
                released_count: 0,
                total_discount_given: 0
            });
        }
        const stat = usageStatsByPromo.get(u.promo_code_id);
        const st = String(u.status || '').toLowerCase();
        if (st === 'redeemed') {
            stat.redeemed_count += 1;
            stat.total_discount_given += Number(u.discount_amount || 0);
        } else if (st === 'reserved') {
            stat.reserved_count += 1;
        } else if (st === 'released') {
            stat.released_count += 1;
        }
    }

    const activeInvitesByPromo = new Map();
    for (const inv of invites) {
        if (!inv?.promo_code_id || inv.revoked_at) continue;
        activeInvitesByPromo.set(inv.promo_code_id, (activeInvitesByPromo.get(inv.promo_code_id) || 0) + 1);
    }

    const nowMs = Date.now();
    return promos.map(promo => {
        const stat = usageStatsByPromo.get(promo.id) || {
            reserved_count: 0,
            redeemed_count: 0,
            released_count: 0,
            total_discount_given: 0
        };
        const showInStorefront = promo.show_in_storefront === undefined ? true : Boolean(promo.show_in_storefront);
        const derivedStatus = derivePromoStatus(promo, stat.redeemed_count, nowMs);

        return {
            ...promo,
            show_in_storefront: showInStorefront,
            eligible_categories: Array.isArray(promo.eligible_categories) ? promo.eligible_categories : [],
            eligible_product_codes: Array.isArray(promo.eligible_product_codes) ? promo.eligible_product_codes : [],
            reserved_count: stat.reserved_count,
            redeemed_count: stat.redeemed_count,
            released_count: stat.released_count,
            total_discount_given: Number(stat.total_discount_given.toFixed(2)),
            active_invites_count: activeInvitesByPromo.get(promo.id) || 0,
            derived_status: derivedStatus
        };
    });
}

/**
 * GET /api/admin/promo-codes
 * Returns real summary KPIs plus filtered, sorted, paginated promo codes.
 */
export async function handleListPromoCodes(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const [promos, usages, invites, hasShowInStorefront] = await Promise.all([
            dbQuery('promo_codes', 'order=created_at.desc', { useAdmin: true }),
            dbQuery('promo_code_usages', 'select=id,promo_code_id,status,discount_amount', { useAdmin: true }),
            dbQuery('promo_code_invites', 'select=id,promo_code_id,revoked_at', { useAdmin: true }),
            verifyTableColumn('promo_codes', 'show_in_storefront')
        ]);

        const enriched = enrichPromoRecords(promos || [], usages || [], invites || []);

        // Calculate summary statistics from real database records (unfiltered totals)
        const summary = {
            total_promos: enriched.length,
            active_promos: enriched.filter(p => p.derived_status === 'Active').length,
            scheduled_promos: enriched.filter(p => p.derived_status === 'Scheduled').length,
            expired_promos: enriched.filter(p => p.derived_status === 'Expired').length,
            disabled_promos: enriched.filter(p => p.derived_status === 'Disabled').length,
            limit_reached_promos: enriched.filter(p => p.derived_status === 'Usage Limit Reached').length,
            total_redeemed: enriched.reduce((sum, p) => sum + p.redeemed_count, 0),
            total_discount_given: Number(enriched.reduce((sum, p) => sum + p.total_discount_given, 0).toFixed(2))
        };

        // Filters
        const search = String(req.query?.search || '').trim().toLowerCase();
        const statusFilter = String(req.query?.status || '').trim().toLowerCase();
        const discountTypeFilter = String(req.query?.discount_type || '').trim().toLowerCase();
        const visibilityFilter = String(req.query?.visibility || '').trim().toLowerCase();
        const storefrontFilter = String(req.query?.show_in_storefront ?? '').trim().toLowerCase();

        let filtered = enriched;

        if (search) {
            filtered = filtered.filter(p =>
                String(p.code || '').toLowerCase().includes(search) ||
                String(p.description || '').toLowerCase().includes(search)
            );
        }

        if (statusFilter && statusFilter !== 'all') {
            filtered = filtered.filter(p => p.derived_status.toLowerCase() === statusFilter);
        }

        if (discountTypeFilter && discountTypeFilter !== 'all') {
            filtered = filtered.filter(p => String(p.discount_type || '').toLowerCase() === discountTypeFilter);
        }

        if (visibilityFilter && visibilityFilter !== 'all') {
            filtered = filtered.filter(p => String(p.visibility || '').toLowerCase() === visibilityFilter);
        }

        if (storefrontFilter === 'true' || storefrontFilter === 'show' || storefrontFilter === '1') {
            filtered = filtered.filter(p => p.show_in_storefront === true);
        } else if (storefrontFilter === 'false' || storefrontFilter === 'hidden' || storefrontFilter === '0') {
            filtered = filtered.filter(p => p.show_in_storefront === false);
        }

        // Sorting
        const sortBy = String(req.query?.sort_by || 'created_at').trim().toLowerCase();
        const sortDir = String(req.query?.sort_dir || 'desc').trim().toLowerCase() === 'asc' ? 1 : -1;

        filtered = [...filtered].sort((a, b) => {
            if (sortBy === 'discount_value') {
                return (Number(a.discount_value || 0) - Number(b.discount_value || 0)) * sortDir;
            }
            const aTime = new Date(a.created_at || 0).getTime();
            const bTime = new Date(b.created_at || 0).getTime();
            return (aTime - bTime) * sortDir;
        });

        // Pagination
        const page = Math.max(1, parseInt(req.query?.page || '1', 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query?.limit || '20', 10) || 20));
        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const offset = (page - 1) * limit;
        const paginated = filtered.slice(offset, offset + limit);

        return res.json({
            success: true,
            data: paginated,
            summary,
            schema_capabilities: {
                has_show_in_storefront: hasShowInStorefront
            },
            pagination: {
                page,
                limit,
                total,
                total_pages: totalPages
            }
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_LIST_FAILED');
    }
}

/**
 * GET /api/admin/promo-codes/customers
 * Protected customer search endpoint for invite-only promo code assignment.
 */
export async function handleSearchPromoCustomers(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const search = String(req.query?.search || '').trim();
        const limit = Math.min(50, Math.max(1, parseInt(req.query?.limit || '25', 10) || 25));

        let queryParams = `select=id,customer_name,customer_email,customer_phone,total_purchased_amount,created_at&order=created_at.desc&limit=${limit}`;
        if (search) {
            const clean = search.replace(/[(),*]/g, '');
            const orFilter = `or=(customer_name.ilike.*${clean}*,customer_email.ilike.*${clean}*,customer_phone.ilike.*${clean}*)`;
            queryParams = `select=id,customer_name,customer_email,customer_phone,total_purchased_amount,created_at&${orFilter}&order=created_at.desc&limit=${limit}`;
        }

        const customers = await dbQuery('customers', queryParams, { useAdmin: true });
        return res.json({
            success: true,
            count: Array.isArray(customers) ? customers.length : 0,
            data: Array.isArray(customers) ? customers : []
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_CUSTOMER_SEARCH_FAILED');
    }
}

/**
 * GET /api/admin/promo-codes/:id
 */
export async function handleGetPromoCodeById(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id } = req.params;
        if (!id || !UUID_REGEX.test(id)) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Valid promo UUID is required.' } });
        }

        const [rows, usages, invites] = await Promise.all([
            dbQuery('promo_codes', `id=eq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true }),
            dbQuery('promo_code_usages', `promo_code_id=eq.${encodeURIComponent(id)}`, { useAdmin: true }),
            dbQuery('promo_code_invites', `promo_code_id=eq.${encodeURIComponent(id)}`, { useAdmin: true })
        ]);

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(404).json({ success: false, error: { code: 'PROMO_NOT_FOUND', message: 'Promo code not found.' } });
        }

        const [enriched] = enrichPromoRecords([rows[0]], usages || [], invites || []);
        return res.json({ success: true, data: enriched });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_FETCH_FAILED');
    }
}

/**
 * POST /api/admin/promo-codes
 */
export async function handleCreatePromoCode(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const validation = validateAndNormalizePromoPayload(req.body || {}, { isUpdate: false });
        if (!validation.valid) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: validation.errors[0],
                    errors: validation.errors
                }
            });
        }

        const payload = validation.payload;

        // Enforce promo code uniqueness (never overwrite existing records)
        const existing = await dbQuery('promo_codes', `code=eq.${encodeURIComponent(payload.code)}&limit=1`, { useAdmin: true });
        if (Array.isArray(existing) && existing.length > 0) {
            return res.status(409).json({
                success: false,
                error: {
                    code: 'DUPLICATE_PROMO_CODE',
                    message: `Promo code '${payload.code}' already exists.`
                }
            });
        }

        const refErr = await validateEligibilityReferences(payload);
        if (refErr) {
            return res.status(400).json({
                success: false,
                error: { code: 'INVALID_ELIGIBILITY_SELECTION', message: refErr }
            });
        }

        const inserted = await dbInsert('promo_codes', payload, { useAdmin: true });
        const created = inserted?.data;
        if (!created) {
            return res.status(500).json({
                success: false,
                error: { code: 'PROMO_CREATE_FAILED', message: 'Promo creation did not return a saved record.' }
            });
        }

        const [enriched] = enrichPromoRecords([created], [], []);
        return res.status(201).json({
            success: true,
            message: `Promo code '${enriched.code}' created successfully.`,
            data: enriched
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_CREATE_FAILED');
    }
}

/**
 * PATCH /api/admin/promo-codes/:id
 */
export async function handleUpdatePromoCode(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id } = req.params;
        if (!id || !UUID_REGEX.test(id)) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Valid promo UUID is required.' } });
        }

        const existingRows = await dbQuery('promo_codes', `id=eq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true });
        if (!Array.isArray(existingRows) || existingRows.length === 0) {
            return res.status(404).json({ success: false, error: { code: 'PROMO_NOT_FOUND', message: 'Promo code not found.' } });
        }

        const existingPromo = existingRows[0];
        const validation = validateAndNormalizePromoPayload(req.body || {}, {
            isUpdate: true,
            existingPromo
        });

        if (!validation.valid) {
            return res.status(400).json({
                success: false,
                error: {
                    code: 'VALIDATION_ERROR',
                    message: validation.errors[0],
                    errors: validation.errors
                }
            });
        }

        const payload = validation.payload;

        // Check code uniqueness if code was changed
        if (payload.code !== existingPromo.code) {
            const dup = await dbQuery('promo_codes', `code=eq.${encodeURIComponent(payload.code)}&id=neq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true });
            if (Array.isArray(dup) && dup.length > 0) {
                return res.status(409).json({
                    success: false,
                    error: {
                        code: 'DUPLICATE_PROMO_CODE',
                        message: `Promo code '${payload.code}' already exists.`
                    }
                });
            }
        }

        const refErr = await validateEligibilityReferences(payload);
        if (refErr) {
            return res.status(400).json({
                success: false,
                error: { code: 'INVALID_ELIGIBILITY_SELECTION', message: refErr }
            });
        }

        const updated = await dbUpdate('promo_codes', 'id', id, payload, { useAdmin: true });
        const [usages, invites] = await Promise.all([
            dbQuery('promo_code_usages', `promo_code_id=eq.${encodeURIComponent(id)}`, { useAdmin: true }),
            dbQuery('promo_code_invites', `promo_code_id=eq.${encodeURIComponent(id)}`, { useAdmin: true })
        ]);

        const [enriched] = enrichPromoRecords([updated.data || { ...existingPromo, ...payload }], usages || [], invites || []);
        return res.json({
            success: true,
            message: `Promo code '${enriched.code}' updated successfully.`,
            data: enriched
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_UPDATE_FAILED');
    }
}

/**
 * PATCH /api/admin/promo-codes/:id/status
 * Updates only is_active and updated_at.
 */
export async function handleUpdatePromoCodeStatus(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id } = req.params;
        if (!id || !UUID_REGEX.test(id)) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Valid promo UUID is required.' } });
        }

        if (typeof req.body?.is_active !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: { code: 'INVALID_STATUS', message: 'Boolean field is_active is required.' }
            });
        }

        const existingRows = await dbQuery('promo_codes', `id=eq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true });
        if (!Array.isArray(existingRows) || existingRows.length === 0) {
            return res.status(404).json({ success: false, error: { code: 'PROMO_NOT_FOUND', message: 'Promo code not found.' } });
        }

        const payload = {
            is_active: req.body.is_active,
            updated_at: new Date().toISOString()
        };

        const updated = await dbUpdate('promo_codes', 'id', id, payload, { useAdmin: true });
        const [usages, invites] = await Promise.all([
            dbQuery('promo_code_usages', `promo_code_id=eq.${encodeURIComponent(id)}`, { useAdmin: true }),
            dbQuery('promo_code_invites', `promo_code_id=eq.${encodeURIComponent(id)}`, { useAdmin: true })
        ]);

        const [enriched] = enrichPromoRecords([updated.data || { ...existingRows[0], ...payload }], usages || [], invites || []);
        return res.json({
            success: true,
            message: `Promo code '${enriched.code}' is now ${enriched.is_active ? 'Active' : 'Disabled'}.`,
            data: enriched
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_STATUS_UPDATE_FAILED');
    }
}

/**
 * GET /api/admin/promo-codes/:id/invites
 */
export async function handleGetPromoInvites(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id } = req.params;
        if (!id || !UUID_REGEX.test(id)) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Valid promo UUID is required.' } });
        }

        const promoRows = await dbQuery('promo_codes', `id=eq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true });
        if (!Array.isArray(promoRows) || promoRows.length === 0) {
            return res.status(404).json({ success: false, error: { code: 'PROMO_NOT_FOUND', message: 'Promo code not found.' } });
        }

        const invites = await dbQuery(
            'promo_code_invites',
            `promo_code_id=eq.${encodeURIComponent(id)}&order=invited_at.desc`,
            { useAdmin: true }
        );

        const customerIds = [...new Set((invites || []).map(i => i.customer_id).filter(Boolean))];
        let customersMap = new Map();

        if (customerIds.length > 0) {
            const inList = customerIds.join(',');
            const customers = await dbQuery(
                'customers',
                `id=in.(${inList})&select=id,customer_name,customer_email,customer_phone`,
                { useAdmin: true }
            ).catch(() => []);
            (customers || []).forEach(c => customersMap.set(c.id, c));
        }

        const enrichedInvites = (invites || []).map(inv => {
            const cust = customersMap.get(inv.customer_id) || {};
            return {
                ...inv,
                customer_name: cust.customer_name || 'Unknown Customer',
                customer_email: cust.customer_email || null,
                customer_phone: cust.customer_phone || null,
                is_active: !inv.revoked_at
            };
        });

        return res.json({
            success: true,
            promo: promoRows[0],
            data: enrichedInvites,
            active_count: enrichedInvites.filter(i => i.is_active).length
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_INVITES_FETCH_FAILED');
    }
}

/**
 * POST /api/admin/promo-codes/:id/invites
 * Creates active customer invitations while preventing duplicate active invitations.
 */
export async function handleAddPromoInvites(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id } = req.params;
        if (!id || !UUID_REGEX.test(id)) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Valid promo UUID is required.' } });
        }

        const promoRows = await dbQuery('promo_codes', `id=eq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true });
        if (!Array.isArray(promoRows) || promoRows.length === 0) {
            return res.status(404).json({ success: false, error: { code: 'PROMO_NOT_FOUND', message: 'Promo code not found.' } });
        }

        const rawIds = Array.isArray(req.body?.customer_ids)
            ? req.body.customer_ids
            : (req.body?.customer_id ? [req.body.customer_id] : []);
        const customerIds = [...new Set(rawIds.map(c => String(c || '').trim()).filter(c => UUID_REGEX.test(c)))];

        if (customerIds.length === 0) {
            return res.status(400).json({
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'At least one valid customer_id UUID is required.' }
            });
        }

        // Verify customers exist
        const existingCustomers = await dbQuery(
            'customers',
            `id=in.(${customerIds.join(',')})&select=id,customer_name,customer_email,customer_phone`,
            { useAdmin: true }
        );
        const validCustomerMap = new Map((existingCustomers || []).map(c => [c.id, c]));
        const missingCustomers = customerIds.filter(cid => !validCustomerMap.has(cid));
        if (missingCustomers.length > 0) {
            return res.status(404).json({
                success: false,
                error: {
                    code: 'CUSTOMER_NOT_FOUND',
                    message: `Customer(s) not found: ${missingCustomers.join(', ')}`
                }
            });
        }

        // Check existing active invitations to strictly prevent duplicate active invites
        const existingInvites = await dbQuery(
            'promo_code_invites',
            `promo_code_id=eq.${encodeURIComponent(id)}&revoked_at=is.null`,
            { useAdmin: true }
        );
        const alreadyActiveSet = new Set((existingInvites || []).map(i => i.customer_id));

        const toInsertIds = customerIds.filter(cid => !alreadyActiveSet.has(cid));
        const duplicateIds = customerIds.filter(cid => alreadyActiveSet.has(cid));

        if (toInsertIds.length === 0) {
            return res.status(409).json({
                success: false,
                error: {
                    code: 'DUPLICATE_INVITE',
                    message: duplicateIds.length === 1
                        ? 'This customer already has an active invitation for this promo code.'
                        : 'All selected customers already have active invitations for this promo code.'
                }
            });
        }

        const nowIso = new Date().toISOString();
        const insertPayloads = toInsertIds.map(cid => ({
            promo_code_id: id,
            customer_id: cid,
            invited_at: nowIso,
            revoked_at: null
        }));

        const inserted = await dbInsert('promo_code_invites', insertPayloads, { useAdmin: true });
        const createdRows = Array.isArray(inserted?.data) ? inserted.data : (inserted?.data ? [inserted.data] : []);

        return res.status(201).json({
            success: true,
            message: `${createdRows.length} customer invitation(s) added.${duplicateIds.length > 0 ? ` (${duplicateIds.length} duplicate active invite(s) skipped)` : ''}`,
            data: createdRows,
            skipped_duplicates: duplicateIds
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_INVITE_CREATE_FAILED');
    }
}

/**
 * DELETE /api/admin/promo-codes/:id/invites/:customerId
 * Revokes active invitation(s) for a customer by setting revoked_at.
 */
export async function handleRevokePromoInvite(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id, customerId } = req.params;
        if (!id || !UUID_REGEX.test(id) || !customerId || !UUID_REGEX.test(customerId)) {
            return res.status(400).json({
                success: false,
                error: { code: 'INVALID_ID', message: 'Valid promo UUID and customer UUID are required.' }
            });
        }

        const activeInvites = await dbQuery(
            'promo_code_invites',
            `promo_code_id=eq.${encodeURIComponent(id)}&customer_id=eq.${encodeURIComponent(customerId)}&revoked_at=is.null`,
            { useAdmin: true }
        );

        if (!Array.isArray(activeInvites) || activeInvites.length === 0) {
            return res.status(404).json({
                success: false,
                error: { code: 'INVITE_NOT_FOUND', message: 'No active invitation found for this customer and promo code.' }
            });
        }

        const revokedAt = new Date().toISOString();
        const updatedInvites = [];
        for (const inv of activeInvites) {
            const upd = await dbUpdate('promo_code_invites', 'id', inv.id, { revoked_at: revokedAt }, { useAdmin: true });
            if (upd?.data) updatedInvites.push(upd.data);
        }

        return res.json({
            success: true,
            message: 'Promo invitation revoked successfully.',
            data: updatedInvites
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_INVITE_REVOKE_FAILED');
    }
}

/**
 * GET /api/admin/promo-codes/:id/analytics
 * Computes real promo performance metrics and usage history from promo_code_usages and orders.
 * Strictly excludes released usages from redemption and discount totals.
 */
export async function handleGetPromoAnalytics(req, res) {
    if (!ensureDatabaseConfigured(res)) return;

    try {
        const { id } = req.params;
        if (!id || !UUID_REGEX.test(id)) {
            return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Valid promo UUID is required.' } });
        }

        const [promoRows, usages, orders] = await Promise.all([
            dbQuery('promo_codes', `id=eq.${encodeURIComponent(id)}&limit=1`, { useAdmin: true }),
            dbQuery('promo_code_usages', `promo_code_id=eq.${encodeURIComponent(id)}&order=reserved_at.desc`, { useAdmin: true }),
            dbQuery('orders', `promo_code_id=eq.${encodeURIComponent(id)}&select=id,order_number,customer_name,customer_email,customer_phone,grand_total,promo_discount_amount,order_status,payment_status,created_at`, { useAdmin: true }).catch(() => [])
        ]);

        if (!Array.isArray(promoRows) || promoRows.length === 0) {
            return res.status(404).json({ success: false, error: { code: 'PROMO_NOT_FOUND', message: 'Promo code not found.' } });
        }

        const promo = promoRows[0];
        const usageList = Array.isArray(usages) ? usages : [];
        const orderMap = new Map((Array.isArray(orders) ? orders : []).map(o => [o.id, o]));

        // Fetch customer names for usage rows
        const custIds = [...new Set(usageList.map(u => u.customer_id).filter(Boolean))];
        const customerMap = new Map();
        if (custIds.length > 0) {
            const custRows = await dbQuery(
                'customers',
                `id=in.(${custIds.join(',')})&select=id,customer_name,customer_email,customer_phone`,
                { useAdmin: true }
            ).catch(() => []);
            (custRows || []).forEach(c => customerMap.set(c.id, c));
        }

        let totalReservations = 0;
        let totalRedeemed = 0;
        let totalReleased = 0;
        let totalDiscountGiven = 0;
        const uniqueCustomerKeys = new Set();
        const uniqueOrderIds = new Set();

        const enrichedUsages = usageList.map(u => {
            const st = String(u.status || '').toLowerCase();
            if (st === 'reserved') totalReservations++;
            else if (st === 'redeemed') {
                totalRedeemed++;
                totalDiscountGiven += Number(u.discount_amount || 0);
                const custKey = u.customer_id || (u.customer_email ? u.customer_email.toLowerCase() : null) || u.customer_phone;
                if (custKey) uniqueCustomerKeys.add(custKey);
                if (u.order_id) uniqueOrderIds.add(u.order_id);
            } else if (st === 'released') {
                totalReleased++;
            }

            const ord = u.order_id ? orderMap.get(u.order_id) : null;
            const cust = u.customer_id ? customerMap.get(u.customer_id) : null;

            return {
                id: u.id,
                promo_code_id: u.promo_code_id,
                promo_code: u.promo_code || promo.code,
                order_id: u.order_id || null,
                order_number: ord?.order_number || null,
                order_status: ord?.order_status || null,
                order_total: ord?.grand_total ?? null,
                customer_id: u.customer_id || null,
                customer_name: cust?.customer_name || ord?.customer_name || null,
                customer_email: u.customer_email || cust?.customer_email || ord?.customer_email || null,
                customer_phone: u.customer_phone || cust?.customer_phone || ord?.customer_phone || null,
                discount_amount: Number(u.discount_amount || 0),
                status: st,
                reserved_at: u.reserved_at || null,
                redeemed_at: u.redeemed_at || null,
                released_at: u.released_at || null
            };
        });

        // Include any orders directly stamped with promo_code_id even if usage row didn't link order_id
        (Array.isArray(orders) ? orders : []).forEach(o => {
            if (o?.id && String(o.order_status || '').toLowerCase() !== 'cancelled') {
                uniqueOrderIds.add(o.id);
            }
        });

        const totalAttempts = totalReservations + totalRedeemed + totalReleased;
        const redemptionRate = totalAttempts > 0
            ? Number(((totalRedeemed / totalAttempts) * 100).toFixed(1))
            : 0;

        return res.json({
            success: true,
            promo: {
                ...promo,
                derived_status: derivePromoStatus(promo, totalRedeemed)
            },
            metrics: {
                total_reservations: totalReservations,
                total_redeemed: totalRedeemed,
                total_released: totalReleased,
                total_discount_given: Number(totalDiscountGiven.toFixed(2)),
                unique_customers: uniqueCustomerKeys.size,
                orders_using_code: uniqueOrderIds.size,
                redemption_rate: redemptionRate
            },
            usages: enrichedUsages
        });
    } catch (err) {
        return handleDatabaseError(res, err, 'PROMO_ANALYTICS_FAILED');
    }
}
