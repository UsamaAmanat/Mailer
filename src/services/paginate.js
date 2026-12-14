'use strict';
/** Server-side pagination for Knex queries (NFR-P-4). */

/**
 * @param {import('knex').Knex.QueryBuilder} qb  query with selects/joins/filters/order
 * @param {{page?:number|string, perPage?:number}} opts
 * @returns {Promise<{rows:any[], total:number, page:number, pages:number, perPage:number}>}
 */
async function paginate(qb, { page = 1, perPage = 25 } = {}) {
  const per = Math.min(200, Math.max(1, Number(perPage) || 25));
  const countRow = await qb.clone().clearSelect().clearOrder().count({ n: '*' }).first();
  const total = Number(countRow ? countRow.n : 0);
  const pages = Math.max(1, Math.ceil(total / per));
  const p = Math.min(pages, Math.max(1, parseInt(page, 10) || 1));
  const rows = await qb.clone().limit(per).offset((p - 1) * per);
  return { rows, total, page: p, pages, perPage: per };
}

module.exports = { paginate };
