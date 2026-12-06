// ==============================================================================
// WISHRITE INVENTORY — AUTH API CONTROLLER
// Authenticates employees, issues HMAC-SHA256 signed wrt_ tokens, and enforces
// server-side database role verification.
// ==============================================================================

import crypto from 'crypto';
import {
    dbQuery,
    hasServerAdminCredential,
    adminClient
} from './supabase-client.js';

export const EMPLOYEE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_FUTURE_CLOCK_SKEW_MS = 60 * 1000; // 60 seconds tolerance

/**
 * Returns the dedicated employee token signing secret.
 * Strictly requires INVENTORY_AUTH_SECRET (never falls back to Supabase keys).
 */
export function getInventoryAuthSecret() {
    return (process.env.INVENTORY_AUTH_SECRET || '').trim();
}

/**
 * Issues a stateless, HMAC-SHA256 signed employee session token:
 * Format: wrt_<base64url(JSON payload)>.<hex_hmac_sha256>
 */
export function signEmployeeToken(employee, options = {}) {
    const secret = getInventoryAuthSecret();
    if (!secret) {
        const err = new Error('Authentication signing secret (INVENTORY_AUTH_SECRET) is not configured.');
        err.code = 'AUTH_CONFIG_MISSING';
        err.status = 503;
        throw err;
    }

    if (!employee || !employee.user_id) {
        const err = new Error('Valid employee user_id is required to sign session token.');
        err.code = 'INVALID_EMPLOYEE';
        err.status = 400;
        throw err;
    }

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : EMPLOYEE_TOKEN_TTL_MS;
    const iat = Number.isFinite(options.iat) ? options.iat : nowMs;
    const exp = Number.isFinite(options.exp) ? options.exp : (iat + ttlMs);

    const payload = {
        v: 1,
        uid: String(employee.user_id).trim(),
        role: String(employee.role || 'Staff').trim(),
        iat,
        exp,
        jti: crypto.randomBytes(8).toString('hex')
    };

    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = crypto
        .createHmac('sha256', secret)
        .update(encodedPayload)
        .digest('hex');

    return `wrt_${encodedPayload}.${signature}`;
}

/**
 * Cryptographically verifies a signed wrt_ employee session token using timingSafeEqual.
 * Rejects unsigned legacy tokens, forged signatures, malformed payloads,
 * expired tokens, and future-dated tokens beyond clock skew tolerance.
 */
export function verifyEmployeeToken(token, options = {}) {
    const secret = getInventoryAuthSecret();
    if (!secret) {
        return {
            valid: false,
            status: 503,
            code: 'AUTH_CONFIG_MISSING',
            message: 'Authentication signing service is not configured on the server.'
        };
    }

    if (!token || typeof token !== 'string' || !token.startsWith('wrt_')) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid employee authorization token.'
        };
    }

    const rawBody = token.slice(4);
    const parts = rawBody.split('.');
    // Must contain strictly two non-empty segments: <base64urlPayload>.<hexHmac>
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Unsigned or malformed employee session token.'
        };
    }

    const [encodedPayload, providedSig] = parts;
    if (!/^[a-f0-9]{64}$/i.test(providedSig)) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Malformed employee token signature.'
        };
    }

    const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(encodedPayload)
        .digest('hex');

    const providedBuf = Buffer.from(providedSig.toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(expectedSig.toLowerCase(), 'hex');

    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid employee session signature.'
        };
    }

    let payload;
    try {
        payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch (_) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Malformed employee session payload.'
        };
    }

    if (
        !payload ||
        payload.v !== 1 ||
        typeof payload.uid !== 'string' ||
        !payload.uid.trim() ||
        !Number.isFinite(payload.iat) ||
        !Number.isFinite(payload.exp)
    ) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid employee session claims.'
        };
    }

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    if (payload.iat > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
        return {
            valid: false,
            status: 401,
            code: 'INVALID_TOKEN_TIMESTAMP',
            message: 'Invalid employee session timestamp.'
        };
    }

    if (payload.exp <= nowMs || (nowMs - payload.iat) > EMPLOYEE_TOKEN_TTL_MS) {
        return {
            valid: false,
            status: 401,
            code: 'SESSION_EXPIRED',
            message: 'Employee session expired. Please log in again.'
        };
    }

    return { valid: true, payload };
}

/**
 * Constant-time equality check for server-to-server secrets.
 */
function timingSafeEqualString(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies an incoming HTTP request from an authenticated Inventory employee
 * (or server service-role / Supabase Admin JWT) and checks authoritative DB role(s).
 */
export async function verifyEmployeeRequest(req, options = {}) {
    if (!req) {
        return { isAuthorized: false, status: 401, code: 'AUTH_REQUIRED', message: 'Authentication required.' };
    }

    const authHeader = req.headers?.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();

    if (!token) {
        return { isAuthorized: false, status: 401, code: 'AUTH_REQUIRED', message: 'Authentication required.' };
    }

    const allowedRoles = Array.isArray(options.allowedRoles) && options.allowedRoles.length > 0
        ? options.allowedRoles.map(r => String(r).trim().toLowerCase())
        : null;
    const adminOnly = Boolean(allowedRoles && allowedRoles.length === 1 && allowedRoles[0] === 'admin');

    // Creator tokens cannot access Inventory employee/admin routes
    if (token.startsWith('crt_')) {
        return {
            isAuthorized: false,
            status: 403,
            code: adminOnly ? 'ADMIN_ACCESS_REQUIRED' : 'EMPLOYEE_ACCESS_REQUIRED',
            message: 'Access denied. Creator accounts are not authorized for Inventory operations.'
        };
    }

    // 1. Supabase Service Role Key / Server Admin Secret (server-to-server only)
    const secretKey = (process.env.SUPABASE_SECRET_KEY || '').trim();
    const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if ((secretKey && timingSafeEqualString(token, secretKey)) ||
        (serviceRoleKey && timingSafeEqualString(token, serviceRoleKey))) {
        return { isAuthorized: true, role: 'Admin', user: { role: 'Admin', type: 'service_role' } };
    }

    const queryOpts = { useAdmin: hasServerAdminCredential() };

    // 2. Supabase Auth JWT (format ey...) verified via Supabase Auth service
    if (token.startsWith('ey') && adminClient?.auth) {
        try {
            const { data: userData, error } = await adminClient.auth.getUser(token);
            if (!error && userData?.user) {
                const u = userData.user;
                let resolvedRole = null;
                let resolvedUser = u;

                if (u.role === 'service_role' || String(u.app_metadata?.role || '').trim().toLowerCase() === 'admin') {
                    resolvedRole = 'Admin';
                } else if (u.email) {
                    const empRows = await dbQuery('employees', `email_id=eq.${encodeURIComponent(u.email)}&limit=1`, queryOpts);
                    if (Array.isArray(empRows) && empRows.length > 0) {
                        if (empRows[0].is_active === false) {
                            return {
                                isAuthorized: false,
                                status: 403,
                                code: 'ACCOUNT_INACTIVE',
                                message: 'Employee account is inactive.'
                            };
                        }
                        resolvedUser = empRows[0];
                        resolvedRole = String(empRows[0].role || 'Staff').trim();
                    }
                }

                if (resolvedRole) {
                    if (!allowedRoles || allowedRoles.includes(resolvedRole.toLowerCase())) {
                        return { isAuthorized: true, role: resolvedRole, user: resolvedUser };
                    }
                    return {
                        isAuthorized: false,
                        status: 403,
                        code: adminOnly ? 'ADMIN_ACCESS_REQUIRED' : 'FORBIDDEN',
                        message: adminOnly
                            ? 'Administrator privileges required for this action.'
                            : 'Your role does not have permission for this action.'
                    };
                }
            }
        } catch (_) {}
        return { isAuthorized: false, status: 401, code: 'INVALID_CREDENTIALS', message: 'Invalid or expired JWT credential.' };
    }

    // 3. HMAC-SHA256 Signed Employee Token (wrt_<payload>.<hmac>)
    if (token.startsWith('wrt_')) {
        const tokenCheck = verifyEmployeeToken(token);
        if (!tokenCheck.valid) {
            return {
                isAuthorized: false,
                status: tokenCheck.status || 401,
                code: tokenCheck.code || 'INVALID_CREDENTIALS',
                message: tokenCheck.message || 'Invalid or expired employee token.'
            };
        }

        let empRows;
        try {
            empRows = await dbQuery(
                'employees',
                `user_id=eq.${encodeURIComponent(tokenCheck.payload.uid)}&limit=1`,
                queryOpts
            );
        } catch (dbErr) {
            return {
                isAuthorized: false,
                status: 503,
                code: 'AUTH_DATABASE_UNAVAILABLE',
                message: 'Database unavailable while verifying employee account.'
            };
        }

        const emp = Array.isArray(empRows) && empRows[0];
        if (!emp) {
            return {
                isAuthorized: false,
                status: 401,
                code: 'INVALID_CREDENTIALS',
                message: 'Employee account no longer exists.'
            };
        }

        if (emp.is_active === false) {
            return {
                isAuthorized: false,
                status: 403,
                code: 'ACCOUNT_INACTIVE',
                message: 'Employee account is inactive.'
            };
        }

        const dbRole = String(emp.role || 'Staff').trim();
        if (allowedRoles && !allowedRoles.includes(dbRole.toLowerCase())) {
            return {
                isAuthorized: false,
                status: 403,
                code: adminOnly ? 'ADMIN_ACCESS_REQUIRED' : 'FORBIDDEN',
                message: adminOnly
                    ? 'Administrator privileges required for this action.'
                    : `Role '${dbRole}' is not authorized to perform this action.`
            };
        }

        return {
            isAuthorized: true,
            role: dbRole,
            user: {
                ...emp,
                id: emp.employee_id,
                role: dbRole
            }
        };
    }

    return {
        isAuthorized: false,
        status: 401,
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid authorization credential format.'
    };
}

/**
 * Express middleware factory enforcing authenticated employee sessions & optional DB roles.
 */
export function requireEmployeeAuth(allowedRoles = null) {
    return async (req, res, next) => {
        try {
            const authCheck = await verifyEmployeeRequest(req, { allowedRoles });
            if (!authCheck || !authCheck.isAuthorized) {
                const status = authCheck?.status || (authCheck?.code === 'AUTH_REQUIRED' ? 401 : 403);
                return res.status(status).json({
                    success: false,
                    error: {
                        code: authCheck?.code || 'AUTH_REQUIRED',
                        message: authCheck?.message || 'Authentication required.'
                    }
                });
            }
            req.employee = authCheck.user;
            req.employeeRole = authCheck.role;
            next();
        } catch (err) {
            console.error('[Employee Auth Middleware Error]:', err.message);
            return res.status(500).json({
                success: false,
                error: { code: 'AUTH_INTERNAL_ERROR', message: 'Unable to verify employee session.' }
            });
        }
    };
}

/**
 * GET /api/auth/verify
 * Validates the caller's session token against INVENTORY_AUTH_SECRET and public.employees.
 */
export async function handleVerifySession(req, res) {
    const authCheck = await verifyEmployeeRequest(req);
    if (!authCheck || !authCheck.isAuthorized) {
        const status = authCheck?.status || 401;
        return res.status(status).json({
            success: false,
            error: {
                code: authCheck?.code || 'INVALID_CREDENTIALS',
                message: authCheck?.message || 'Session is invalid or expired.'
            }
        });
    }

    const emp = authCheck.user || {};
    return res.json({
        success: true,
        data: {
            user: {
                id: emp.employee_id ?? emp.id,
                employee_id: emp.employee_id ?? emp.id,
                user_id: emp.user_id,
                first_name: emp.first_name || '',
                last_name: emp.last_name || '',
                role: authCheck.role,
                phone_number: emp.phone_number || '',
                email_id: emp.email_id || '',
                address: emp.address || '',
                city: emp.city || '',
                state: emp.state || '',
                country: emp.country || 'India',
                shop_name: 'WishRite',
                is_active: emp.is_active !== false
            }
        }
    });
}

/**
 * POST /api/auth/login
 */
export async function handleLogin(req, res) {
    try {
        const { user_id, pin } = req.body || {};

        if (!user_id || !pin) {
            return res.status(400).json({
                success: false,
                error: { message: 'User ID and PIN/Password are required' }
            });
        }

        if (!getInventoryAuthSecret()) {
            return res.status(503).json({
                success: false,
                error: {
                    code: 'AUTH_CONFIG_MISSING',
                    message: 'Authentication signing service is not configured on the server.'
                }
            });
        }

        const cleanUserId = String(user_id).trim();
        const cleanPin = String(pin).trim();

        // Query employees table for this user_id
        let employees;
        try {
            employees = await dbQuery(
                'employees',
                `user_id=eq.${encodeURIComponent(cleanUserId)}&limit=1`,
                { useAdmin: hasServerAdminCredential() }
            );
        } catch (dbErr) {
            console.error('[AUTH] Inventory user lookup failed', {
                message: dbErr?.message,
                code: dbErr?.code,
                details: dbErr?.details,
                hint: dbErr?.hint
            });
            return res.status(503).json({
                success: false,
                error: {
                    code: 'AUTH_DATABASE_UNAVAILABLE',
                    message: 'Database unavailable. Unable to verify credentials.'
                }
            });
        }

        const emp = Array.isArray(employees) && employees[0];
        if (!emp) {
            return res.status(401).json({
                success: false,
                error: { code: 'INVALID_CREDENTIALS', message: 'Invalid User ID or PIN' }
            });
        }

        // Verify Password or PIN (matches stored password or pin)
        const storedPwd = emp.password ? String(emp.password).trim() : '';
        const storedPin = emp.pin ? String(emp.pin).trim() : '';
        if (storedPwd !== cleanPin && storedPin !== cleanPin) {
            return res.status(401).json({
                success: false,
                error: { code: 'INVALID_CREDENTIALS', message: 'Invalid User ID or Password' }
            });
        }

        if (emp.is_active === false) {
            return res.status(403).json({
                success: false,
                error: { code: 'ACCOUNT_INACTIVE', message: 'Employee account is inactive.' }
            });
        }

        // Generate sanitized user payload (NEVER return PIN or Password)
        const userProfile = {
            id: emp.employee_id,
            employee_id: emp.employee_id,
            user_id: emp.user_id,
            first_name: emp.first_name,
            last_name: emp.last_name || '',
            role: emp.role || 'Staff',
            phone_number: emp.phone_number || '',
            email_id: emp.email_id || '',
            address: emp.address || '',
            city: emp.city || '',
            state: emp.state || '',
            country: emp.country || 'India',
            shop_name: 'WishRite',
            is_active: emp.is_active !== false
        };

        const signedToken = signEmployeeToken(userProfile);

        return res.json({
            success: true,
            message: `Welcome back, ${userProfile.first_name}!`,
            data: {
                user: userProfile,
                token: signedToken
            }
        });
    } catch (err) {
        if (err?.code === 'AUTH_CONFIG_MISSING') {
            return res.status(503).json({
                success: false,
                error: {
                    code: 'AUTH_CONFIG_MISSING',
                    message: 'Authentication signing service is not configured on the server.'
                }
            });
        }
        console.error('[Auth Login Error]:', err.message);
        return res.status(500).json({
            success: false,
            error: { code: 'AUTH_FAILED', message: err.message || 'Authentication failed' }
        });
    }
}

/**
 * GET /api/auth/setup-status
 * CASE 1: Query succeeds and count = 0 -> 200 { success: true, data: { count: 0, has_admin: false } }
 * CASE 2: Query succeeds and count > 0 -> 200 { success: true, data: { count: N, has_admin: true } }
 * CASE 3: DB query fails -> 503 { success: false, error: { code: "AUTH_DATABASE_UNAVAILABLE", message: "..." } }
 */
export async function handleCheckSetup(req, res) {
    try {
        const rows = await dbQuery('employees', 'select=employee_id&limit=10');
        const count = Array.isArray(rows) ? rows.length : 0;
        return res.status(200).json({
            success: true,
            data: {
                count,
                has_admin: count > 0
            }
        });
    } catch (err) {
        console.error('[AUTH] Inventory user setup check failed', {
            message: err?.message,
            code: err?.code,
            details: err?.details,
            hint: err?.hint
        });
        return res.status(503).json({
            success: false,
            error: {
                code: 'AUTH_DATABASE_UNAVAILABLE',
                message: 'Unable to verify existing Inventory users.'
            }
        });
    }
}

/**
 * POST /api/auth/setup
 * Only allowed if employees table is genuinely empty
 */
export async function handleInitialSetup(req, res) {
    try {
        // Verify database is truly empty before allowing initial setup
        const existing = await dbQuery('employees', 'select=employee_id&limit=1');
        if (Array.isArray(existing) && existing.length > 0) {
            return res.status(403).json({
                success: false,
                error: {
                    code: 'SETUP_DISABLED',
                    message: 'System is already initialized with existing employees. Master setup is disabled.'
                }
            });
        }

        const { first_name, last_name, user_id, pin, phone_number } = req.body || {};
        if (!first_name || !user_id || !pin) {
            return res.status(400).json({ success: false, error: { message: 'Missing required setup fields' } });
        }
        const payload = {
            first_name: String(first_name).trim(),
            last_name: String(last_name || '').trim(),
            user_id: String(user_id).trim(),
            pin: String(pin).trim(),
            password: String(pin).trim(),
            role: 'Admin',
            phone_number: String(phone_number || '').trim(),
            created_at: new Date().toISOString()
        };
        const { dbInsert } = await import('./supabase-client.js');
        const result = await dbInsert('employees', payload);
        return res.status(201).json({ success: true, message: 'Admin account created successfully', data: result.data });
    } catch (err) {
        return res.status(500).json({ success: false, error: { message: err.message } });
    }
}

/**
 * GET /api/employees
 */
export async function handleGetEmployees(req, res) {
    try {
        const rows = await dbQuery(
            'employees',
            'select=employee_id,user_id,first_name,last_name,role,phone_number,email_id,address,city,state,country,created_at&order=created_at.desc',
            { useAdmin: hasServerAdminCredential() }
        );
        const sanitized = (rows || []).map(r => ({
            ...r,
            id: r.employee_id,
            is_active: r.is_active !== false
        }));
        return res.json({ success: true, data: sanitized });
    } catch (err) {
        return res.status(500).json({ success: false, error: { message: err.message } });
    }
}

/**
 * POST /api/employees
 */
export async function handleCreateEmployee(req, res) {
    try {
        const { first_name, last_name, user_id, pin, role, phone_number, email_id, address, city, state, country } = req.body || {};
        if (!first_name || !user_id || !pin) {
            return res.status(400).json({ success: false, error: { message: 'Missing required fields' } });
        }
        const payload = {
            first_name: String(first_name).trim(),
            last_name: String(last_name || '').trim(),
            user_id: String(user_id).trim(),
            pin: String(pin).trim(),
            password: String(pin).trim(),
            role: String(role || 'Staff').trim(),
            phone_number: String(phone_number || '').trim(),
            email_id: String(email_id || '').trim(),
            address: String(address || '').trim(),
            city: String(city || '').trim(),
            state: String(state || '').trim(),
            country: String(country || 'India').trim(),
            created_at: new Date().toISOString()
        };
        const { dbInsert } = await import('./supabase-client.js');
        const result = await dbInsert('employees', payload, { useAdmin: hasServerAdminCredential() });
        const created = result?.data ? { ...result.data } : null;
        if (created) {
            delete created.pin;
            delete created.password;
        }
        return res.status(201).json({ success: true, message: 'Employee added successfully', data: created });
    } catch (err) {
        return res.status(500).json({ success: false, error: { message: err.message } });
    }
}

// Vercel Serverless Function entry point (dynamic import prevents circular ESM dependencies)
export default async function handler(req, res) {
    const { app } = await import('../server.js');
    return app(req, res);
}
