import type { PoolClient } from "pg";
import { embedTexts, toVectorLiteral } from "./embeddings.js";

export const RAG_TABLES = [
  "products",
  "categories",
  "customers",
  "suppliers",
  "employees",
  "shippers",
  "region",
  "territories",
  "us_states",
  "orders",
] as const;

export type RagTable = (typeof RAG_TABLES)[number];

interface EmbeddingRecord {
  sourceId: string;
  content: string;
  metadata: Record<string, unknown>;
}

interface ProductRow {
  product_id: number;
  product_name: string;
  quantity_per_unit: string | null;
  unit_price: string | number | null;
  units_in_stock: number | null;
  discontinued: number | null;
  supplier_name: string | null;
  category_name: string | null;
  category_description: string | null;
}

interface ProductFilter {
  productIds?: number[];
  categoryIds?: number[];
  supplierIds?: number[];
}

const joinLines = (lines: Array<string | false | null | undefined>) =>
  lines.filter((line): line is string => Boolean(line)).join("\n");

const field = (label: string, value: unknown) =>
  value !== null && value !== undefined && String(value).trim() !== ""
    ? `${label}: ${String(value).trim()}`
    : "";

async function upsertEmbeddings(
  db: PoolClient,
  sourceTable: RagTable,
  records: EmbeddingRecord[],
): Promise<number> {
  if (records.length === 0) return 0;

  const contents = records.map(r => r.content);
  const vectors: number[][] = [];
  for (let start = 0; start < contents.length; start += 64) {
    vectors.push(...await embedTexts(contents.slice(start, start + 64)));
  }

  for (let i = 0; i < records.length; i++) {
    await db.query(
      `INSERT INTO northwind_embeddings
         (source_table, source_id, chunk_index, content, embedding, metadata)
       VALUES ($1, $2, 0, $3, $4::vector, $5::jsonb)
       ON CONFLICT (source_table, source_id, chunk_index)
       DO UPDATE SET content=EXCLUDED.content, embedding=EXCLUDED.embedding,
                     metadata=EXCLUDED.metadata, updated_at=NOW()`,
      [
        sourceTable,
        records[i].sourceId,
        records[i].content,
        toVectorLiteral(vectors[i]),
        JSON.stringify(records[i].metadata),
      ],
    );
  }

  return records.length;
}

export async function syncProductEmbeddings(
  db: PoolClient,
  filter: ProductFilter = {},
): Promise<number> {
  const conditions: string[] = [];
  const params: number[][] = [];

  if (filter.productIds !== undefined) {
    if (filter.productIds.length === 0) return 0;
    params.push(filter.productIds);
    conditions.push(`p.product_id = ANY($${params.length}::int[])`);
  }
  if (filter.categoryIds !== undefined) {
    if (filter.categoryIds.length === 0) return 0;
    params.push(filter.categoryIds);
    conditions.push(`p.category_id = ANY($${params.length}::int[])`);
  }
  if (filter.supplierIds !== undefined) {
    if (filter.supplierIds.length === 0) return 0;
    params.push(filter.supplierIds);
    conditions.push(`p.supplier_id = ANY($${params.length}::int[])`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await db.query<ProductRow>(
    `SELECT p.product_id, p.product_name, p.quantity_per_unit,
            p.unit_price, p.units_in_stock, p.discontinued,
            s.company_name AS supplier_name,
            c.category_name, c.description AS category_description
     FROM products p
     LEFT JOIN categories c ON c.category_id = p.category_id
     LEFT JOIN suppliers s ON s.supplier_id = p.supplier_id
     ${where}
     ORDER BY p.product_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "products",
    rows.map(row => ({
      sourceId: String(row.product_id),
      content: joinLines([
        field("Product", row.product_name),
        field("ID", row.product_id),
        field("Category", row.category_name),
        field("Category details", row.category_description),
        field("Supplier", row.supplier_name),
        field("Packaging", row.quantity_per_unit),
        field("Unit price", row.unit_price),
        field("Units in stock", row.units_in_stock),
        row.discontinued === 1 ? "Status: discontinued" : "Status: active",
      ]),
      metadata: {
        product_id: row.product_id,
        product_name: row.product_name,
        category_name: row.category_name,
        unit_price: row.unit_price !== null ? Number(row.unit_price) : null,
        units_in_stock: row.units_in_stock,
        discontinued: row.discontinued,
      },
    })),
  );
}

export async function syncCategoryEmbeddings(db: PoolClient, categoryIds?: number[]): Promise<number> {
  if (categoryIds !== undefined && categoryIds.length === 0) return 0;
  const where = categoryIds !== undefined ? "WHERE category_id = ANY($1::int[])" : "";
  const params = categoryIds !== undefined ? [categoryIds] : [];
  const { rows } = await db.query(
    `SELECT category_id, category_name, description FROM categories ${where} ORDER BY category_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "categories",
    rows.map(row => ({
      sourceId: String(row.category_id),
      content: joinLines([
        field("Category", row.category_name),
        field("ID", row.category_id),
        field("Description", row.description),
      ]),
      metadata: {
        category_id: row.category_id,
        category_name: row.category_name,
      },
    })),
  );
}

export async function syncCustomerEmbeddings(db: PoolClient, customerIds?: string[]): Promise<number> {
  if (customerIds !== undefined && customerIds.length === 0) return 0;
  const normalized = customerIds?.map(id => id.toUpperCase());
  const where = normalized !== undefined ? "WHERE customer_id = ANY($1::text[])" : "";
  const params = normalized !== undefined ? [normalized] : [];
  const { rows } = await db.query(
    `SELECT customer_id, company_name, contact_name, contact_title,
            address, city, region, postal_code, country, phone, fax
     FROM customers ${where} ORDER BY customer_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "customers",
    rows.map(row => ({
      sourceId: String(row.customer_id),
      content: joinLines([
        field("Customer", row.company_name),
        field("ID", row.customer_id),
        field("Contact", row.contact_name),
        field("Title", row.contact_title),
        field("Address", row.address),
        field("City", row.city),
        field("Region", row.region),
        field("Postal code", row.postal_code),
        field("Country", row.country),
        field("Phone", row.phone),
      ]),
      metadata: {
        customer_id: row.customer_id,
        company_name: row.company_name,
        city: row.city,
        country: row.country,
      },
    })),
  );
}

export async function syncSupplierEmbeddings(db: PoolClient, supplierIds?: number[]): Promise<number> {
  if (supplierIds !== undefined && supplierIds.length === 0) return 0;
  const where = supplierIds !== undefined ? "WHERE supplier_id = ANY($1::int[])" : "";
  const params = supplierIds !== undefined ? [supplierIds] : [];
  const { rows } = await db.query(
    `SELECT supplier_id, company_name, contact_name, contact_title,
            address, city, region, postal_code, country, phone, fax, homepage
     FROM suppliers ${where} ORDER BY supplier_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "suppliers",
    rows.map(row => ({
      sourceId: String(row.supplier_id),
      content: joinLines([
        field("Supplier", row.company_name),
        field("ID", row.supplier_id),
        field("Contact", row.contact_name),
        field("Title", row.contact_title),
        field("Address", row.address),
        field("City", row.city),
        field("Region", row.region),
        field("Postal code", row.postal_code),
        field("Country", row.country),
        field("Phone", row.phone),
        field("Homepage", row.homepage),
      ]),
      metadata: {
        supplier_id: row.supplier_id,
        company_name: row.company_name,
        city: row.city,
        country: row.country,
      },
    })),
  );
}

export async function syncEmployeeEmbeddings(db: PoolClient, employeeIds?: number[]): Promise<number> {
  if (employeeIds !== undefined && employeeIds.length === 0) return 0;
  const where = employeeIds !== undefined ? "WHERE e.employee_id = ANY($1::int[])" : "";
  const params = employeeIds !== undefined ? [employeeIds] : [];
  const { rows } = await db.query(
    `SELECT e.employee_id, e.first_name, e.last_name, e.title, e.title_of_courtesy,
            e.city, e.region, e.country, e.home_phone, e.extension, e.notes,
            e.reports_to, e.hire_date::text AS hire_date,
            STRING_AGG(TRIM(t.territory_description), ', ' ORDER BY t.territory_id) AS territories
     FROM employees e
     LEFT JOIN employee_territories et ON et.employee_id = e.employee_id
     LEFT JOIN territories t ON t.territory_id = et.territory_id
     ${where}
     GROUP BY e.employee_id
     ORDER BY e.employee_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "employees",
    rows.map(row => ({
      sourceId: String(row.employee_id),
      content: joinLines([
        field("Employee", [row.title_of_courtesy, row.first_name, row.last_name].filter(Boolean).join(" ")),
        field("ID", row.employee_id),
        field("Title", row.title),
        field("Hire date", row.hire_date),
        field("City", row.city),
        field("Region", row.region),
        field("Country", row.country),
        field("Phone", row.home_phone),
        field("Extension", row.extension),
        field("Reports to", row.reports_to),
        field("Territories", row.territories),
        field("Notes", row.notes),
      ]),
      metadata: {
        employee_id: row.employee_id,
        full_name: [row.first_name, row.last_name].filter(Boolean).join(" "),
        title: row.title,
        city: row.city,
        country: row.country,
      },
    })),
  );
}

export async function syncShipperEmbeddings(db: PoolClient, shipperIds?: number[]): Promise<number> {
  if (shipperIds !== undefined && shipperIds.length === 0) return 0;
  const where = shipperIds !== undefined ? "WHERE shipper_id = ANY($1::int[])" : "";
  const params = shipperIds !== undefined ? [shipperIds] : [];
  const { rows } = await db.query(
    `SELECT shipper_id, company_name, phone FROM shippers ${where} ORDER BY shipper_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "shippers",
    rows.map(row => ({
      sourceId: String(row.shipper_id),
      content: joinLines([
        field("Shipper", row.company_name),
        field("ID", row.shipper_id),
        field("Phone", row.phone),
      ]),
      metadata: {
        shipper_id: row.shipper_id,
        company_name: row.company_name,
      },
    })),
  );
}

export async function syncRegionEmbeddings(db: PoolClient, regionIds?: number[]): Promise<number> {
  if (regionIds !== undefined && regionIds.length === 0) return 0;
  const where = regionIds !== undefined ? "WHERE region_id = ANY($1::int[])" : "";
  const params = regionIds !== undefined ? [regionIds] : [];
  const { rows } = await db.query(
    `SELECT region_id, TRIM(region_description) AS region_description FROM region ${where} ORDER BY region_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "region",
    rows.map(row => ({
      sourceId: String(row.region_id),
      content: joinLines([
        field("Region", row.region_description),
        field("ID", row.region_id),
      ]),
      metadata: {
        region_id: row.region_id,
        region_description: row.region_description,
      },
    })),
  );
}

export async function syncTerritoryEmbeddings(db: PoolClient, territoryIds?: string[]): Promise<number> {
  if (territoryIds !== undefined && territoryIds.length === 0) return 0;
  const where = territoryIds !== undefined ? "WHERE t.territory_id = ANY($1::text[])" : "";
  const params = territoryIds !== undefined ? [territoryIds] : [];
  const { rows } = await db.query(
    `SELECT t.territory_id, TRIM(t.territory_description) AS territory_description,
            t.region_id, TRIM(r.region_description) AS region_description
     FROM territories t
     LEFT JOIN region r ON r.region_id = t.region_id
     ${where}
     ORDER BY t.territory_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "territories",
    rows.map(row => ({
      sourceId: String(row.territory_id),
      content: joinLines([
        field("Territory", row.territory_description),
        field("ID", row.territory_id),
        field("Region", row.region_description),
        field("Region ID", row.region_id),
      ]),
      metadata: {
        territory_id: row.territory_id,
        territory_description: row.territory_description,
        region_id: row.region_id,
        region_description: row.region_description,
      },
    })),
  );
}

export async function syncUsStateEmbeddings(db: PoolClient, stateIds?: number[]): Promise<number> {
  if (stateIds !== undefined && stateIds.length === 0) return 0;
  const where = stateIds !== undefined ? "WHERE state_id = ANY($1::int[])" : "";
  const params = stateIds !== undefined ? [stateIds] : [];
  const { rows } = await db.query(
    `SELECT state_id, state_name, state_abbr, state_region FROM us_states ${where} ORDER BY state_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "us_states",
    rows.map(row => ({
      sourceId: String(row.state_id),
      content: joinLines([
        field("US State", row.state_name),
        field("ID", row.state_id),
        field("Abbreviation", row.state_abbr),
        field("Region", row.state_region),
      ]),
      metadata: {
        state_id: row.state_id,
        state_name: row.state_name,
        state_abbr: row.state_abbr,
        state_region: row.state_region,
      },
    })),
  );
}

export async function syncOrderEmbeddings(db: PoolClient, orderIds?: number[]): Promise<number> {
  if (orderIds !== undefined && orderIds.length === 0) return 0;
  const where = orderIds !== undefined ? "WHERE o.order_id = ANY($1::int[])" : "";
  const params = orderIds !== undefined ? [orderIds] : [];
  const { rows } = await db.query(
    `SELECT o.order_id, o.customer_id, c.company_name AS customer_name,
            o.order_date::text AS order_date, o.shipped_date::text AS shipped_date,
            o.ship_name, o.ship_city, o.ship_country,
            s.company_name AS shipper_name,
            CONCAT_WS(' ', e.first_name, e.last_name) AS employee_name,
            STRING_AGG(
              CASE WHEN p.product_name IS NOT NULL
                   THEN p.product_name || ' x' || d.quantity
                   ELSE NULL END,
              ', ' ORDER BY d.product_id
            ) AS items,
            ROUND(COALESCE(SUM(d.unit_price * d.quantity * (1 - d.discount)), 0)::numeric, 2) AS total
     FROM orders o
     LEFT JOIN customers c ON c.customer_id = o.customer_id
     LEFT JOIN shippers s ON s.shipper_id = o.ship_via
     LEFT JOIN employees e ON e.employee_id = o.employee_id
     LEFT JOIN order_details d ON d.order_id = o.order_id
     LEFT JOIN products p ON p.product_id = d.product_id
     ${where}
     GROUP BY o.order_id, c.company_name, s.company_name, e.first_name, e.last_name
     ORDER BY o.order_id`,
    params,
  );

  return upsertEmbeddings(
    db,
    "orders",
    rows.map(row => ({
      sourceId: String(row.order_id),
      content: joinLines([
        field("Order ID", row.order_id),
        field("Customer", row.customer_name ? `${row.customer_name} (${row.customer_id ?? ""})` : row.customer_id),
        field("Order date", row.order_date),
        field("Shipped date", row.shipped_date),
        field("Ship to", [row.ship_name, row.ship_city, row.ship_country].filter(Boolean).join(", ")),
        field("Shipper", row.shipper_name),
        field("Employee", row.employee_name),
        field("Items", row.items),
        field("Order total", row.total),
      ]),
      metadata: {
        order_id: row.order_id,
        customer_id: row.customer_id,
        order_date: row.order_date,
        ship_country: row.ship_country,
        total: Number(row.total ?? 0),
      },
    })),
  );
}

export async function syncAllDatabaseEmbeddings(db: PoolClient): Promise<Record<RagTable, number>> {
  return {
    products: await syncProductEmbeddings(db),
    categories: await syncCategoryEmbeddings(db),
    customers: await syncCustomerEmbeddings(db),
    suppliers: await syncSupplierEmbeddings(db),
    employees: await syncEmployeeEmbeddings(db),
    shippers: await syncShipperEmbeddings(db),
    region: await syncRegionEmbeddings(db),
    territories: await syncTerritoryEmbeddings(db),
    us_states: await syncUsStateEmbeddings(db),
    orders: await syncOrderEmbeddings(db),
  };
}

export async function deleteStaleEmbeddings(db: PoolClient): Promise<number> {
  const checks: Array<{ table: RagTable; existsSql: string }> = [
    { table: "products", existsSql: "SELECT 1 FROM products p WHERE p.product_id::text = e.source_id" },
    { table: "categories", existsSql: "SELECT 1 FROM categories c WHERE c.category_id::text = e.source_id" },
    { table: "customers", existsSql: "SELECT 1 FROM customers c WHERE c.customer_id = e.source_id" },
    { table: "suppliers", existsSql: "SELECT 1 FROM suppliers s WHERE s.supplier_id::text = e.source_id" },
    { table: "employees", existsSql: "SELECT 1 FROM employees em WHERE em.employee_id::text = e.source_id" },
    { table: "shippers", existsSql: "SELECT 1 FROM shippers sh WHERE sh.shipper_id::text = e.source_id" },
    { table: "region", existsSql: "SELECT 1 FROM region r WHERE r.region_id::text = e.source_id" },
    { table: "territories", existsSql: "SELECT 1 FROM territories t WHERE t.territory_id = e.source_id" },
    { table: "us_states", existsSql: "SELECT 1 FROM us_states u WHERE u.state_id::text = e.source_id" },
    { table: "orders", existsSql: "SELECT 1 FROM orders o WHERE o.order_id::text = e.source_id" },
  ];

  let deleted = 0;
  for (const check of checks) {
    const res = await db.query(
      `DELETE FROM northwind_embeddings e
       WHERE e.source_table = $1
         AND NOT EXISTS (${check.existsSql})`,
      [check.table],
    );
    deleted += res.rowCount ?? 0;
  }

  // Remove any rows from disallowed or legacy tables (including app_users if ever present)
  const extra = await db.query(
    `DELETE FROM northwind_embeddings WHERE NOT (source_table = ANY($1::text[]))`,
    [RAG_TABLES],
  );
  deleted += extra.rowCount ?? 0;

  return deleted;
}
