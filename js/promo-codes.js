// ==============================================================================
// WISHRITE INVENTORY — DYNAMIC PROMO CODES ADMIN MODULE
// Manages Promo Dashboard, Create/Edit Modal, Customer Invitations & Analytics.
// All requests authenticate through WishRiteAPI with verified Admin credentials.
// ==============================================================================

(function () {
    const promoState = {
        items: [],
        summary: {
            total_promos: 0,
            active_promos: 0,
            scheduled_promos: 0,
            expired_promos: 0,
            total_redeemed: 0,
            total_discount_given: 0
        },
        pagination: { page: 1, limit: 15, total: 0, total_pages: 1 },
        filters: {
            search: '',
            status: 'all',
            discount_type: 'all',
            visibility: 'all',
            show_in_storefront: 'all',
            sort_by: 'created_at',
            sort_dir: 'desc'
        },
        loading: false,
        editingPromoId: null,
        invitesPromoId: null,
        selectedInviteCustomerIds: new Set(),
        searchedCustomers: [],
        catalogMeta: {
            loaded: false,
            categories: [],
            products: [],
            collections: [],
            occasions: []
        }
    };

    function esc(val) {
        if (val === undefined || val === null) return '';
        return String(val)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatCurrency(val) {
        const num = Number(val || 0);
        return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 });
    }

    function formatDateTime(iso) {
        if (!iso) return '—';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function toDateTimeLocalValue(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function formatDiscountBadge(p) {
        if (p.discount_type === 'percentage') {
            return `${Number(p.discount_value || 0)}% OFF`;
        }
        if (p.discount_type === 'fixed_amount') {
            return `${formatCurrency(p.discount_value)} OFF`;
        }
        if (p.discount_type === 'free_shipping') {
            return 'FREE SHIPPING';
        }
        return `${p.discount_value || 0}`;
    }

    function getStatusBadgeHtml(status) {
        const map = {
            'Active': 'bg-emerald-100 text-emerald-800 border-emerald-200',
            'Scheduled': 'bg-sky-100 text-sky-800 border-sky-200',
            'Expired': 'bg-amber-100 text-amber-800 border-amber-200',
            'Disabled': 'bg-slate-200 text-slate-700 border-slate-300',
            'Usage Limit Reached': 'bg-rose-100 text-rose-800 border-rose-200',
            'Draft': 'bg-purple-100 text-purple-800 border-purple-200'
        };
        const cls = map[status] || 'bg-slate-100 text-slate-700 border-slate-200';
        return `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${cls}">${esc(status || 'Active')}</span>`;
    }

    function formatCollectionLabel(slug) {
        if (!slug) return '';
        return String(slug)
            .split('_')
            .map(w => w.charAt(0).toUpperCase() + w.slice(1))
            .join(' ');
    }

    async function ensureCatalogMetadata() {
        if (promoState.catalogMeta.loaded) return promoState.catalogMeta;

        try {
            const [cats, prods, occs] = await Promise.all([
                window.WishRiteAPI.getCategories().catch(() => []),
                window.WishRiteAPI.getProducts().catch(() => []),
                window.WishRiteAPI.getOccasions().catch(() => [])
            ]);

            const categorySet = new Set();
            (cats || []).forEach(c => {
                const n = c?.category_name || c?.name;
                if (n) categorySet.add(String(n).trim());
            });
            (prods || []).forEach(p => {
                if (p?.category) categorySet.add(String(p.category).trim());
            });

            const collectionSet = new Set();
            (prods || []).forEach(p => {
                if (p?.catalog_type) collectionSet.add(String(p.catalog_type).trim());
            });

            promoState.catalogMeta = {
                loaded: true,
                categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
                products: (prods || []).map(p => ({
                    product_code: p.product_code,
                    product_name: p.product_name,
                    category: p.category || ''
                })).filter(p => p.product_code),
                collections: Array.from(collectionSet).sort(),
                occasions: (occs || []).map(o => ({
                    slug: o.slug || o.occasion_slug,
                    name: o.name || o.occasion_name || o.slug
                })).filter(o => o.slug)
            };
        } catch (err) {
            console.warn('[PromoCodes] Could not load catalog metadata:', err.message);
        }

        return promoState.catalogMeta;
    }

    window.loadPromoCodesDashboard = async function (pageOverride = null) {
        if (pageOverride !== null) promoState.pagination.page = pageOverride;

        const tbody = document.getElementById('promo-codes-tbody');
        const mobileList = document.getElementById('promo-codes-mobile-list');
        const errorBox = document.getElementById('promo-error-banner');
        const schemaWarn = document.getElementById('promo-schema-warning');

        if (errorBox) errorBox.classList.add('hidden');

        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="10" class="py-10 text-center text-slate-400 text-xs font-medium">Loading promo codes from database...</td></tr>`;
        }
        if (mobileList) {
            mobileList.innerHTML = `<div class="p-6 text-center text-slate-400 text-xs font-medium bg-white rounded-2xl border border-slate-200">Loading promo codes...</div>`;
        }

        promoState.loading = true;
        try {
            const params = {
                page: promoState.pagination.page,
                limit: promoState.pagination.limit,
                sort_by: promoState.filters.sort_by,
                sort_dir: promoState.filters.sort_dir
            };
            if (promoState.filters.search) params.search = promoState.filters.search;
            if (promoState.filters.status !== 'all') params.status = promoState.filters.status;
            if (promoState.filters.discount_type !== 'all') params.discount_type = promoState.filters.discount_type;
            if (promoState.filters.visibility !== 'all') params.visibility = promoState.filters.visibility;
            if (promoState.filters.show_in_storefront !== 'all') params.show_in_storefront = promoState.filters.show_in_storefront;

            const res = await window.WishRiteAPI.getPromoCodes(params);

            promoState.items = res.data || [];
            promoState.summary = res.summary || promoState.summary;
            promoState.pagination = res.pagination || promoState.pagination;

            if (schemaWarn) {
                if (res.schema_capabilities && res.schema_capabilities.has_show_in_storefront === false) {
                    schemaWarn.classList.remove('hidden');
                } else {
                    schemaWarn.classList.add('hidden');
                }
            }

            renderPromoSummaryCards();
            renderPromoListing();
            renderPromoPagination();
        } catch (err) {
            console.error('[PromoCodes] Load failed:', err);
            if (errorBox) {
                errorBox.textContent = err.status === 401 || err.status === 403
                    ? `Authorization Error (${err.status}): ${err.message} Please log out and sign in again as Admin.`
                    : `Unable to load promo codes: ${err.message}`;
                errorBox.classList.remove('hidden');
            }
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="10" class="py-10 text-center text-rose-600 text-xs font-semibold">${esc(err.message)}</td></tr>`;
            }
            if (mobileList) {
                mobileList.innerHTML = `<div class="p-6 text-center text-rose-600 text-xs font-semibold bg-white rounded-2xl border border-rose-200">${esc(err.message)}</div>`;
            }
        } finally {
            promoState.loading = false;
        }
    };

    function renderPromoSummaryCards() {
        const s = promoState.summary || {};
        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };
        setTxt('promo-kpi-total', String(s.total_promos ?? 0));
        setTxt('promo-kpi-active', String(s.active_promos ?? 0));
        setTxt('promo-kpi-scheduled', String(s.scheduled_promos ?? 0));
        setTxt('promo-kpi-expired', String(s.expired_promos ?? 0));
        setTxt('promo-kpi-redeemed', String(s.total_redeemed ?? 0));
        setTxt('promo-kpi-discount', formatCurrency(s.total_discount_given ?? 0));
    }

    function renderPromoListing() {
        const tbody = document.getElementById('promo-codes-tbody');
        const mobileList = document.getElementById('promo-codes-mobile-list');
        const items = promoState.items || [];

        if (items.length === 0) {
            const emptyMsg = 'No promo codes match the selected filters.';
            if (tbody) tbody.innerHTML = `<tr><td colspan="10" class="py-10 text-center text-slate-400 text-xs">${emptyMsg}</td></tr>`;
            if (mobileList) mobileList.innerHTML = `<div class="p-8 text-center text-slate-400 text-xs bg-white rounded-2xl border border-slate-200">${emptyMsg}</div>`;
            return;
        }

        if (tbody) {
            tbody.innerHTML = items.map(p => {
                const isInviteOnly = p.visibility === 'invite_only';
                const visibilityHtml = isInviteOnly
                    ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">✉️ Invite Only (${p.active_invites_count || 0})</span>`
                    : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-teal-50 text-teal-800 border border-teal-200">🌐 Public</span>`;

                const storefrontHtml = p.show_in_storefront
                    ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">👁️ Show in Coupons</span>`
                    : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200" title="Hidden from storefront coupon list, redeemable manually at checkout">🙈 Hidden (Manual Entry)</span>`;

                const validityStr = (p.start_date || p.end_date)
                    ? `<div class="text-[11px] leading-tight text-slate-600">
                           <div>Start: ${p.start_date ? esc(formatDateTime(p.start_date)) : 'Immediate'}</div>
                           <div>End: ${p.end_date ? esc(formatDateTime(p.end_date)) : 'No Expiry'}</div>
                       </div>`
                    : `<span class="text-[11px] text-slate-500">Always Valid</span>`;

                const usageStr = `
                    <div class="font-bold text-slate-800">${p.redeemed_count || 0} / ${p.usage_limit ? p.usage_limit : '∞'}</div>
                    <div class="text-[10px] text-slate-400">${p.per_customer_limit ? `${p.per_customer_limit}/cust` : 'Unlimited/cust'}</div>
                `;

                const scopeLabel = p.scope && p.scope !== 'all'
                    ? `<span class="inline-block mt-1 px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded text-[10px] font-semibold uppercase">${esc(p.scope)}</span>`
                    : '';

                const firstOrderTag = p.first_order_only
                    ? `<span class="inline-block mt-1 ml-1 px-1.5 py-0.5 bg-pink-50 text-pink-700 border border-pink-200 rounded text-[10px] font-semibold">1st Order</span>`
                    : '';

                const maxDiscNote = (p.discount_type === 'percentage' && p.maximum_discount !== null && p.maximum_discount !== undefined)
                    ? `<div class="text-[10px] text-slate-400">Cap: ${formatCurrency(p.maximum_discount)}</div>`
                    : '';

                return `
                    <tr class="hover:bg-slate-50/80 transition">
                        <td class="py-3.5 px-3 align-top">
                            <div class="font-mono font-extrabold text-sm text-[#5E3435] tracking-wide">${esc(p.code)}</div>
                            <div>${scopeLabel}${firstOrderTag}</div>
                        </td>
                        <td class="py-3.5 px-3 align-top max-w-[200px]">
                            <div class="text-xs text-slate-700 line-clamp-2">${esc(p.description || '—')}</div>
                        </td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap">
                            <div class="font-extrabold text-xs text-slate-900">${esc(formatDiscountBadge(p))}</div>
                            ${maxDiscNote}
                        </td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap">${visibilityHtml}</td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap">${storefrontHtml}</td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap text-xs font-semibold text-slate-700">${formatCurrency(p.minimum_order_value || 0)}</td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap text-xs">${usageStr}</td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap">${validityStr}</td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap">${getStatusBadgeHtml(p.derived_status)}</td>
                        <td class="py-3.5 px-3 align-top whitespace-nowrap text-right">
                            <div class="inline-flex items-center gap-1">
                                <button type="button" onclick="openPromoEditModal('${esc(p.id)}')" title="Edit Promo Code"
                                    class="px-2 py-1 text-[11px] font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition">Edit</button>
                                <button type="button" onclick="togglePromoActiveStatus('${esc(p.id)}', ${p.is_active ? 'false' : 'true'})"
                                    title="${p.is_active ? 'Disable Promo' : 'Enable Promo'}"
                                    class="px-2 py-1 text-[11px] font-bold rounded-lg transition ${p.is_active ? 'text-amber-700 bg-amber-50 hover:bg-amber-100' : 'text-emerald-700 bg-emerald-50 hover:bg-emerald-100'}">
                                    ${p.is_active ? 'Disable' : 'Enable'}
                                </button>
                                <button type="button" onclick="openPromoAnalyticsModal('${esc(p.id)}')" title="View Analytics"
                                    class="px-2 py-1 text-[11px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition">📊 Analytics</button>
                                ${isInviteOnly ? `
                                <button type="button" onclick="openPromoInvitesModal('${esc(p.id)}')" title="Manage Invitations"
                                    class="px-2 py-1 text-[11px] font-bold text-[#5E3435] bg-rose-50 hover:bg-rose-100 rounded-lg transition">✉️ Invites</button>
                                ` : ''}
                            </div>
                        </td>
                    </tr>
                `;
            }).join('');
        }

        if (mobileList) {
            mobileList.innerHTML = items.map(p => {
                const isInviteOnly = p.visibility === 'invite_only';
                return `
                    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
                        <div class="flex items-start justify-between gap-2">
                            <div>
                                <div class="font-mono font-extrabold text-base text-[#5E3435]">${esc(p.code)}</div>
                                <div class="text-xs text-slate-500 mt-0.5">${esc(p.description || 'No description')}</div>
                            </div>
                            ${getStatusBadgeHtml(p.derived_status)}
                        </div>
                        <div class="grid grid-cols-2 gap-2 text-xs bg-slate-50 p-2.5 rounded-xl">
                            <div><span class="text-slate-400">Discount:</span> <strong class="text-slate-900">${esc(formatDiscountBadge(p))}</strong></div>
                            <div><span class="text-slate-400">Min Order:</span> <strong>${formatCurrency(p.minimum_order_value || 0)}</strong></div>
                            <div><span class="text-slate-400">Visibility:</span> <strong>${isInviteOnly ? `Invite Only (${p.active_invites_count || 0})` : 'Public'}</strong></div>
                            <div><span class="text-slate-400">Storefront:</span> <strong>${p.show_in_storefront ? 'Show in Coupons' : 'Hidden (Manual)'}</strong></div>
                            <div><span class="text-slate-400">Usage:</span> <strong>${p.redeemed_count || 0} / ${p.usage_limit || '∞'}</strong></div>
                            <div><span class="text-slate-400">Scope:</span> <strong class="uppercase">${esc(p.scope || 'all')}</strong></div>
                        </div>
                        <div class="flex flex-wrap gap-1.5 pt-1">
                            <button type="button" onclick="openPromoEditModal('${esc(p.id)}')" class="px-3 py-1.5 text-xs font-bold bg-slate-100 text-slate-700 rounded-lg">Edit</button>
                            <button type="button" onclick="togglePromoActiveStatus('${esc(p.id)}', ${p.is_active ? 'false' : 'true'})"
                                class="px-3 py-1.5 text-xs font-bold rounded-lg ${p.is_active ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}">
                                ${p.is_active ? 'Disable' : 'Enable'}
                            </button>
                            <button type="button" onclick="openPromoAnalyticsModal('${esc(p.id)}')" class="px-3 py-1.5 text-xs font-bold bg-indigo-50 text-indigo-700 rounded-lg">📊 Analytics</button>
                            ${isInviteOnly ? `<button type="button" onclick="openPromoInvitesModal('${esc(p.id)}')" class="px-3 py-1.5 text-xs font-bold bg-rose-50 text-[#5E3435] rounded-lg">✉️ Invites</button>` : ''}
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    function renderPromoPagination() {
        const infoEl = document.getElementById('promo-pagination-info');
        const prevBtn = document.getElementById('promo-prev-page');
        const nextBtn = document.getElementById('promo-next-page');
        const { page, limit, total, total_pages } = promoState.pagination;

        if (infoEl) {
            const start = total === 0 ? 0 : (page - 1) * limit + 1;
            const end = Math.min(page * limit, total);
            infoEl.textContent = `Showing ${start}-${end} of ${total} promo codes (Page ${page} of ${total_pages})`;
        }
        if (prevBtn) prevBtn.disabled = page <= 1;
        if (nextBtn) nextBtn.disabled = page >= total_pages;
    }

    window.applyPromoFilters = function () {
        promoState.filters.search = (document.getElementById('promo-filter-search')?.value || '').trim();
        promoState.filters.status = document.getElementById('promo-filter-status')?.value || 'all';
        promoState.filters.discount_type = document.getElementById('promo-filter-discount-type')?.value || 'all';
        promoState.filters.visibility = document.getElementById('promo-filter-visibility')?.value || 'all';
        promoState.filters.show_in_storefront = document.getElementById('promo-filter-storefront')?.value || 'all';

        const sortVal = document.getElementById('promo-sort')?.value || 'created_at:desc';
        const [sortBy, sortDir] = sortVal.split(':');
        promoState.filters.sort_by = sortBy || 'created_at';
        promoState.filters.sort_dir = sortDir || 'desc';

        window.loadPromoCodesDashboard(1);
    };

    window.changePromoPage = function (delta) {
        const next = promoState.pagination.page + delta;
        if (next < 1 || next > promoState.pagination.total_pages) return;
        window.loadPromoCodesDashboard(next);
    };

    window.togglePromoActiveStatus = async function (promoId, nextActive) {
        try {
            await window.WishRiteAPI.updatePromoCodeStatus(promoId, nextActive);
            await window.loadPromoCodesDashboard();
        } catch (err) {
            alert('Failed to update promo status: ' + err.message);
        }
    };

    // ==============================================================================
    // CREATE / EDIT MODAL CONTROLLER
    // ==============================================================================

    function renderEligibilitySelectors(selectedCategories = [], selectedProducts = [], selectedCollection = '', selectedOccasion = '') {
        const meta = promoState.catalogMeta;

        const catContainer = document.getElementById('promo-f-categories-list');
        if (catContainer) {
            const selectedSet = new Set(selectedCategories.map(c => c.toLowerCase()));
            if (meta.categories.length === 0) {
                catContainer.innerHTML = `<span class="text-xs text-slate-400">No categories found in Inventory.</span>`;
            } else {
                catContainer.innerHTML = meta.categories.map(cat => `
                    <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs cursor-pointer hover:bg-slate-100">
                        <input type="checkbox" name="promo-cat-chk" value="${esc(cat)}" ${selectedSet.has(cat.toLowerCase()) ? 'checked' : ''} class="rounded text-[#5E3435]">
                        <span>${esc(cat)}</span>
                    </label>
                `).join('');
            }
        }

        const prodContainer = document.getElementById('promo-f-products-list');
        if (prodContainer) {
            const selectedProdSet = new Set(selectedProducts.map(c => c.toUpperCase()));
            if (meta.products.length === 0) {
                prodContainer.innerHTML = `<span class="text-xs text-slate-400">No products found in Inventory.</span>`;
            } else {
                prodContainer.innerHTML = meta.products.map(pr => `
                    <label class="promo-prod-option flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-slate-50 rounded-lg text-xs cursor-pointer border-b border-slate-100 last:border-0"
                        data-search="${esc((pr.product_code + ' ' + pr.product_name + ' ' + pr.category).toLowerCase())}">
                        <span class="flex items-center gap-2 min-w-0">
                            <input type="checkbox" name="promo-prod-chk" value="${esc(pr.product_code)}" ${selectedProdSet.has(String(pr.product_code).toUpperCase()) ? 'checked' : ''} class="rounded text-[#5E3435]">
                            <span class="font-mono font-bold text-slate-800">${esc(pr.product_code)}</span>
                            <span class="text-slate-600 truncate">${esc(pr.product_name)}</span>
                        </span>
                        <span class="text-[10px] text-slate-400 shrink-0">${esc(pr.category)}</span>
                    </label>
                `).join('');
            }
        }

        const colSelect = document.getElementById('promo-f-collection');
        if (colSelect) {
            const cols = meta.collections.length ? meta.collections : [];
            colSelect.innerHTML = `<option value="">-- Select Collection --</option>` +
                cols.map(c => `<option value="${esc(c)}" ${c === selectedCollection ? 'selected' : ''}>${esc(formatCollectionLabel(c))}</option>`).join('');
        }

        const occSelect = document.getElementById('promo-f-occasion');
        if (occSelect) {
            const occs = meta.occasions.length ? meta.occasions : [];
            occSelect.innerHTML = `<option value="">-- Select Occasion --</option>` +
                occs.map(o => `<option value="${esc(o.slug)}" ${o.slug === selectedOccasion ? 'selected' : ''}>${esc(o.name)}</option>`).join('');
        }
    }

    window.filterPromoProductPicker = function (query) {
        const q = String(query || '').trim().toLowerCase();
        document.querySelectorAll('.promo-prod-option').forEach(el => {
            const hay = el.getAttribute('data-search') || '';
            el.style.display = (!q || hay.includes(q)) ? 'flex' : 'none';
        });
    };

    window.onPromoScopeChange = function () {
        const scope = document.getElementById('promo-f-scope')?.value || 'all';
        ['categories', 'products', 'collection', 'occasion'].forEach(key => {
            const box = document.getElementById(`promo-scope-box-${key}`);
            if (box) {
                if (scope === key) box.classList.remove('hidden');
                else box.classList.add('hidden');
            }
        });
    };

    window.onPromoDiscountTypeChange = function () {
        const type = document.getElementById('promo-f-discount-type')?.value || 'percentage';
        const valInput = document.getElementById('promo-f-discount-value');
        const maxInput = document.getElementById('promo-f-max-discount');
        const label = document.getElementById('promo-f-discount-value-label');

        if (type === 'free_shipping') {
            if (valInput) {
                valInput.value = '0';
                valInput.disabled = true;
            }
            if (maxInput) {
                maxInput.value = '';
                maxInput.disabled = true;
            }
            if (label) label.textContent = 'Discount Value (Free Shipping = ₹0)';
        } else {
            if (valInput) valInput.disabled = false;
            if (maxInput) maxInput.disabled = false;
            if (label) {
                label.textContent = type === 'percentage' ? 'Discount Value (%) *' : 'Discount Value (₹) *';
            }
        }
    };

    window.openPromoCreateModal = async function () {
        await ensureCatalogMetadata();
        promoState.editingPromoId = null;

        document.getElementById('promo-modal-title').textContent = 'Create New Promo Code';
        document.getElementById('promo-form-submit-btn').textContent = 'Create Promo Code';
        document.getElementById('promo-form-error')?.classList.add('hidden');

        document.getElementById('promo-f-code').value = '';
        document.getElementById('promo-f-description').value = '';
        document.getElementById('promo-f-visibility').value = 'public';
        document.getElementById('promo-f-show-in-storefront').value = 'true';
        document.getElementById('promo-f-is-active').checked = true;
        document.getElementById('promo-f-discount-type').value = 'percentage';
        document.getElementById('promo-f-discount-value').value = '10';
        document.getElementById('promo-f-max-discount').value = '';
        document.getElementById('promo-f-min-order').value = '0';
        document.getElementById('promo-f-scope').value = 'all';
        document.getElementById('promo-f-start-date').value = '';
        document.getElementById('promo-f-end-date').value = '';
        document.getElementById('promo-f-usage-limit').value = '';
        document.getElementById('promo-f-per-customer-limit').value = '';
        document.getElementById('promo-f-first-order-only').checked = false;

        renderEligibilitySelectors([], [], '', '');
        window.onPromoDiscountTypeChange();
        window.onPromoScopeChange();

        document.getElementById('promo-form-modal')?.classList.remove('hidden');
    };

    window.openPromoEditModal = async function (promoId) {
        await ensureCatalogMetadata();
        let promo = promoState.items.find(p => p.id === promoId);
        if (!promo) {
            try {
                promo = await window.WishRiteAPI.getPromoCode(promoId);
            } catch (err) {
                return alert('Failed to load promo details: ' + err.message);
            }
        }

        promoState.editingPromoId = promo.id;
        document.getElementById('promo-modal-title').textContent = `Edit Promo: ${promo.code}`;
        document.getElementById('promo-form-submit-btn').textContent = 'Save Changes';
        document.getElementById('promo-form-error')?.classList.add('hidden');

        document.getElementById('promo-f-code').value = promo.code || '';
        document.getElementById('promo-f-description').value = promo.description || '';
        document.getElementById('promo-f-visibility').value = promo.visibility || 'public';
        document.getElementById('promo-f-show-in-storefront').value = promo.show_in_storefront ? 'true' : 'false';
        document.getElementById('promo-f-is-active').checked = promo.is_active !== false;
        document.getElementById('promo-f-discount-type').value = promo.discount_type || 'percentage';
        document.getElementById('promo-f-discount-value').value = promo.discount_value ?? 0;
        document.getElementById('promo-f-max-discount').value = promo.maximum_discount ?? '';
        document.getElementById('promo-f-min-order').value = promo.minimum_order_value ?? 0;
        document.getElementById('promo-f-scope').value = promo.scope || 'all';
        document.getElementById('promo-f-start-date').value = toDateTimeLocalValue(promo.start_date);
        document.getElementById('promo-f-end-date').value = toDateTimeLocalValue(promo.end_date);
        document.getElementById('promo-f-usage-limit').value = promo.usage_limit ?? '';
        document.getElementById('promo-f-per-customer-limit').value = promo.per_customer_limit ?? '';
        document.getElementById('promo-f-first-order-only').checked = Boolean(promo.first_order_only);

        renderEligibilitySelectors(
            promo.eligible_categories || [],
            promo.eligible_product_codes || [],
            promo.eligible_collection || '',
            promo.occasion_slug || ''
        );
        window.onPromoDiscountTypeChange();
        window.onPromoScopeChange();

        document.getElementById('promo-form-modal')?.classList.remove('hidden');
    };

    window.closePromoFormModal = function () {
        document.getElementById('promo-form-modal')?.classList.add('hidden');
    };

    window.submitPromoForm = async function (event) {
        event.preventDefault();
        const errEl = document.getElementById('promo-form-error');
        const submitBtn = document.getElementById('promo-form-submit-btn');

        const showErr = (msg) => {
            if (errEl) {
                errEl.textContent = msg;
                errEl.classList.remove('hidden');
            } else {
                alert(msg);
            }
        };

        if (errEl) errEl.classList.add('hidden');

        const code = (document.getElementById('promo-f-code')?.value || '').trim().toUpperCase();
        const discountType = document.getElementById('promo-f-discount-type')?.value || 'percentage';
        const discountValueRaw = document.getElementById('promo-f-discount-value')?.value;
        const maxDiscRaw = document.getElementById('promo-f-max-discount')?.value;
        const minOrderRaw = document.getElementById('promo-f-min-order')?.value;
        const scope = document.getElementById('promo-f-scope')?.value || 'all';
        const startRaw = document.getElementById('promo-f-start-date')?.value;
        const endRaw = document.getElementById('promo-f-end-date')?.value;
        const usageLimitRaw = document.getElementById('promo-f-usage-limit')?.value;
        const perCustomerLimitRaw = document.getElementById('promo-f-per-customer-limit')?.value;

        if (!code || !/^[A-Z0-9_-]{2,50}$/.test(code)) {
            return showErr('Promo code must be 2-50 uppercase letters/numbers (hyphens or underscores allowed).');
        }

        const discountValue = discountType === 'free_shipping' ? 0 : Number(discountValueRaw);
        if (discountType === 'percentage' && (!Number.isFinite(discountValue) || discountValue <= 0 || discountValue > 100)) {
            return showErr('Percentage discount must be between 0.01 and 100.');
        }
        if (discountType === 'fixed_amount' && (!Number.isFinite(discountValue) || discountValue <= 0)) {
            return showErr('Fixed amount discount must be greater than 0.');
        }

        const minOrder = minOrderRaw === '' ? 0 : Number(minOrderRaw);
        if (!Number.isFinite(minOrder) || minOrder < 0) {
            return showErr('Minimum order value cannot be negative.');
        }

        if (startRaw && endRaw && new Date(startRaw).getTime() > new Date(endRaw).getTime()) {
            return showErr('End date must be on or after the start date.');
        }

        const selectedCategories = Array.from(document.querySelectorAll('input[name="promo-cat-chk"]:checked')).map(el => el.value);
        const selectedProducts = Array.from(document.querySelectorAll('input[name="promo-prod-chk"]:checked')).map(el => el.value);
        const selectedCollection = document.getElementById('promo-f-collection')?.value || null;
        const selectedOccasion = document.getElementById('promo-f-occasion')?.value || null;

        if (scope === 'categories' && selectedCategories.length === 0) {
            return showErr('Please select at least one eligible category.');
        }
        if (scope === 'products' && selectedProducts.length === 0) {
            return showErr('Please select at least one eligible product code.');
        }
        if (scope === 'collection' && !selectedCollection) {
            return showErr('Please select an eligible collection.');
        }
        if (scope === 'occasion' && !selectedOccasion) {
            return showErr('Please select an occasion.');
        }

        const payload = {
            code,
            description: (document.getElementById('promo-f-description')?.value || '').trim() || null,
            visibility: document.getElementById('promo-f-visibility')?.value || 'public',
            show_in_storefront: document.getElementById('promo-f-show-in-storefront')?.value === 'true',
            is_active: document.getElementById('promo-f-is-active')?.checked !== false,
            discount_type: discountType,
            discount_value: discountValue,
            maximum_discount: maxDiscRaw !== '' ? Number(maxDiscRaw) : null,
            minimum_order_value: minOrder,
            scope,
            eligible_categories: scope === 'categories' ? selectedCategories : [],
            eligible_product_codes: scope === 'products' ? selectedProducts : [],
            eligible_collection: scope === 'collection' ? selectedCollection : null,
            occasion_slug: scope === 'occasion' ? selectedOccasion : null,
            start_date: startRaw ? new Date(startRaw).toISOString() : null,
            end_date: endRaw ? new Date(endRaw).toISOString() : null,
            usage_limit: usageLimitRaw !== '' ? parseInt(usageLimitRaw, 10) : null,
            per_customer_limit: perCustomerLimitRaw !== '' ? parseInt(perCustomerLimitRaw, 10) : null,
            first_order_only: Boolean(document.getElementById('promo-f-first-order-only')?.checked)
        };

        if (submitBtn) submitBtn.disabled = true;
        try {
            if (promoState.editingPromoId) {
                await window.WishRiteAPI.updatePromoCode(promoState.editingPromoId, payload);
            } else {
                await window.WishRiteAPI.createPromoCode(payload);
            }
            window.closePromoFormModal();
            await window.loadPromoCodesDashboard();
        } catch (err) {
            showErr(err.message || 'Failed to save promo code.');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    };

    // ==============================================================================
    // PROMO INVITATIONS MODAL CONTROLLER
    // ==============================================================================

    window.openPromoInvitesModal = async function (promoId) {
        promoState.invitesPromoId = promoId;
        promoState.selectedInviteCustomerIds.clear();

        document.getElementById('promo-invites-modal')?.classList.remove('hidden');
        document.getElementById('promo-invite-cust-search').value = '';
        await Promise.all([
            loadPromoInvitesList(promoId),
            window.searchPromoInviteCustomers()
        ]);
    };

    window.closePromoInvitesModal = function () {
        document.getElementById('promo-invites-modal')?.classList.add('hidden');
    };

    async function loadPromoInvitesList(promoId) {
        const tbody = document.getElementById('promo-invites-tbody');
        const titleEl = document.getElementById('promo-invites-title');
        if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-slate-400 text-xs">Loading invitations...</td></tr>`;

        try {
            const res = await window.WishRiteAPI.getPromoInvites(promoId);
            if (titleEl && res.promo) {
                titleEl.textContent = `Manage Invites — ${res.promo.code} (${res.active_count || 0} active)`;
            }
            const invites = res.data || [];
            if (!tbody) return;

            if (invites.length === 0) {
                tbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-slate-400 text-xs">No customers invited yet. Search and select customers above to invite.</td></tr>`;
                return;
            }

            tbody.innerHTML = invites.map(inv => `
                <tr class="hover:bg-slate-50">
                    <td class="py-2.5 px-3 text-xs font-bold text-slate-800">${esc(inv.customer_name)}</td>
                    <td class="py-2.5 px-3 text-xs text-slate-600">
                        <div>${esc(inv.customer_email || '—')}</div>
                        <div class="text-[10px] text-slate-400">${esc(inv.customer_phone || '')}</div>
                    </td>
                    <td class="py-2.5 px-3 text-xs text-slate-500 whitespace-nowrap">${esc(formatDateTime(inv.invited_at))}</td>
                    <td class="py-2.5 px-3 text-xs whitespace-nowrap">
                        ${inv.is_active
                            ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">Active</span>`
                            : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-600" title="Revoked ${esc(formatDateTime(inv.revoked_at))}">Revoked</span>`
                        }
                    </td>
                    <td class="py-2.5 px-3 text-right whitespace-nowrap">
                        ${inv.is_active
                            ? `<button type="button" onclick="revokePromoCustomerInvite('${esc(inv.customer_id)}')" class="px-2.5 py-1 text-[11px] font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 rounded-lg transition">Revoke</button>`
                            : `<span class="text-[10px] text-slate-400">${esc(formatDateTime(inv.revoked_at))}</span>`
                        }
                    </td>
                </tr>
            `).join('');
        } catch (err) {
            if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-rose-600 text-xs">${esc(err.message)}</td></tr>`;
        }
    }

    window.searchPromoInviteCustomers = async function () {
        const query = (document.getElementById('promo-invite-cust-search')?.value || '').trim();
        const container = document.getElementById('promo-invite-cust-results');
        if (container) container.innerHTML = `<div class="p-3 text-xs text-slate-400">Searching customers...</div>`;

        try {
            const customers = await window.WishRiteAPI.searchPromoCustomers(query, 20);
            promoState.searchedCustomers = customers;
            if (!container) return;

            if (customers.length === 0) {
                container.innerHTML = `<div class="p-3 text-xs text-slate-400">No matching customers found.</div>`;
                return;
            }

            container.innerHTML = customers.map(c => `
                <label class="flex items-center justify-between gap-2 px-3 py-2 hover:bg-slate-50 border-b border-slate-100 last:border-0 text-xs cursor-pointer">
                    <span class="flex items-center gap-2 min-w-0">
                        <input type="checkbox" onchange="togglePromoCustomerSelect('${esc(c.id)}', this.checked)"
                            ${promoState.selectedInviteCustomerIds.has(c.id) ? 'checked' : ''} class="rounded text-[#5E3435]">
                        <span class="font-bold text-slate-800 truncate">${esc(c.customer_name || 'Unnamed')}</span>
                    </span>
                    <span class="text-[11px] text-slate-500 shrink-0">${esc(c.customer_email || c.customer_phone || '')}</span>
                </label>
            `).join('');
        } catch (err) {
            if (container) container.innerHTML = `<div class="p-3 text-xs text-rose-600">${esc(err.message)}</div>`;
        }
    };

    window.togglePromoCustomerSelect = function (customerId, checked) {
        if (checked) promoState.selectedInviteCustomerIds.add(customerId);
        else promoState.selectedInviteCustomerIds.delete(customerId);
    };

    window.addSelectedPromoInvites = async function () {
        if (!promoState.invitesPromoId) return;
        const ids = Array.from(promoState.selectedInviteCustomerIds);
        if (ids.length === 0) {
            return alert('Please select at least one customer to invite.');
        }

        try {
            const res = await window.WishRiteAPI.addPromoInvites(promoState.invitesPromoId, ids);
            promoState.selectedInviteCustomerIds.clear();
            await loadPromoInvitesList(promoState.invitesPromoId);
            await window.searchPromoInviteCustomers();
            await window.loadPromoCodesDashboard();
            if (res.message) alert(res.message);
        } catch (err) {
            alert(err.message || 'Failed to add invitations.');
        }
    };

    window.revokePromoCustomerInvite = async function (customerId) {
        if (!promoState.invitesPromoId) return;
        if (!confirm('Revoke this customer\'s invitation to this promo code?')) return;

        try {
            await window.WishRiteAPI.revokePromoInvite(promoState.invitesPromoId, customerId);
            await loadPromoInvitesList(promoState.invitesPromoId);
            await window.loadPromoCodesDashboard();
        } catch (err) {
            alert(err.message || 'Failed to revoke invitation.');
        }
    };

    // ==============================================================================
    // PROMO ANALYTICS MODAL CONTROLLER
    // ==============================================================================

    window.openPromoAnalyticsModal = async function (promoId) {
        document.getElementById('promo-analytics-modal')?.classList.remove('hidden');
        const tbody = document.getElementById('promo-analytics-tbody');
        if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-slate-400 text-xs">Loading analytics...</td></tr>`;

        try {
            const res = await window.WishRiteAPI.getPromoAnalytics(promoId);
            const p = res.promo || {};
            const m = res.metrics || {};

            document.getElementById('promo-analytics-title').textContent = `Promo Analytics — ${p.code || ''}`;
            document.getElementById('promo-an-reserved').textContent = String(m.total_reservations ?? 0);
            document.getElementById('promo-an-redeemed').textContent = String(m.total_redeemed ?? 0);
            document.getElementById('promo-an-released').textContent = String(m.total_released ?? 0);
            document.getElementById('promo-an-discount').textContent = formatCurrency(m.total_discount_given ?? 0);
            document.getElementById('promo-an-customers').textContent = String(m.unique_customers ?? 0);
            document.getElementById('promo-an-orders').textContent = String(m.orders_using_code ?? 0);
            document.getElementById('promo-an-rate').textContent = `${m.redemption_rate ?? 0}%`;

            const usages = res.usages || [];
            if (!tbody) return;
            if (usages.length === 0) {
                tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-slate-400 text-xs">No usage or reservation history recorded for this promo code yet.</td></tr>`;
                return;
            }

            tbody.innerHTML = usages.map(u => {
                const statusCls = u.status === 'redeemed'
                    ? 'bg-emerald-100 text-emerald-800'
                    : (u.status === 'reserved' ? 'bg-amber-100 text-amber-800' : 'bg-slate-200 text-slate-700');

                return `
                    <tr class="hover:bg-slate-50">
                        <td class="py-2.5 px-3 text-xs font-mono font-bold text-slate-800">${esc(u.order_number || u.order_id || '—')}</td>
                        <td class="py-2.5 px-3 text-xs">
                            <div class="font-bold text-slate-800">${esc(u.customer_name || u.customer_email || u.customer_phone || 'Guest')}</div>
                            <div class="text-[10px] text-slate-400">${esc(u.customer_email || u.customer_phone || '')}</div>
                        </td>
                        <td class="py-2.5 px-3 text-xs font-mono font-bold text-[#5E3435]">${esc(u.promo_code)}</td>
                        <td class="py-2.5 px-3 text-xs font-bold text-slate-900">${formatCurrency(u.discount_amount || 0)}</td>
                        <td class="py-2.5 px-3 text-xs"><span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${statusCls}">${esc(u.status)}</span></td>
                        <td class="py-2.5 px-3 text-xs text-slate-500 whitespace-nowrap">${esc(formatDateTime(u.reserved_at))}</td>
                        <td class="py-2.5 px-3 text-xs text-slate-500 whitespace-nowrap">${esc(formatDateTime(u.redeemed_at))}</td>
                    </tr>
                `;
            }).join('');
        } catch (err) {
            if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-rose-600 text-xs">${esc(err.message)}</td></tr>`;
        }
    };

    window.closePromoAnalyticsModal = function () {
        document.getElementById('promo-analytics-modal')?.classList.add('hidden');
    };
})();
