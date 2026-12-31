
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pg from "pg";
import { z } from "zod";
import { isRelated } from "./check.js";
import { embedTexts, toVectorLiteral } from "./embeddings.js";
import { syncProductEmbeddings } from "./catalog-index.js";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", e => console.error(e.message));
export const query = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const reply = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

export function registerQuestionCheckTool(server: McpServer) {
  server.tool(
  "check_question",
  "MANDATORY FIRST TOOL for EVERY user message: call this tool with the exact current user message and wait for its result before answering or calling any other tool, including web search. If client approval is requested, ask the user to approve this tool call and then wait for the tool result; the approval prompt itself is not a check result. Only requests to read or change Northwind business records are allowed. Technology, AI, computers, software, programming, science, engineering, industry trends, RAG, embeddings, MCP, this server, weather, and all other non-database topics must be BLOCKED, including mixed requests. After BLOCKED or CHECK FAILED, do not use any other tool and reply only with its refusal/failure message. If this tool is unavailable, approval is denied, or it has not been called for the current message, do not answer.",
  {
    question: z.string().describe("The user's current message"),
    history: z.array(z.string()).default([]).describe("Up to 3 earlier user messages"),
  },
  async ({ question, history }) => {
    let text = "BLOCKED. Reply only: I can only answer questions about the database.";
    try {
      if (await isRelated(question, history)) text = "ALLOWED. Answer using only the northwind tools.";
    } catch (e) {
      console.error((e as Error).message);
      text = "CHECK FAILED. Do not answer. Say the question could not be checked.";
    }
    return { content: [{ type: "text" as const, text }] };
  });
}

export function registerReadOnlyTools(server: McpServer) {
  server.tool("get_schema", "List all database tables and columns", async () => reply(await query(
    `SELECT table_name, string_agg(column_name, ', ' ORDER BY ordinal_position) AS columns
     FROM information_schema.columns WHERE table_schema='public' AND table_name <> 'app_users'
     GROUP BY table_name ORDER BY table_name`)));

  server.tool("run_select", "Read any database data with one SELECT query (max 200 rows, use offset for more)",
    { sql: z.string(), offset: z.number().int().min(0).default(0) },
    async ({ sql, offset }) => {
      const db = await pool.connect();
      try {
        await db.query("BEGIN READ ONLY");
        await db.query("SET LOCAL statement_timeout = 5000");
        // parameters force a single statement
        const r = await db.query(`SELECT * FROM (${sql.trim().replace(/;$/, "")}\n) q LIMIT 200 OFFSET $1`, [offset]);
        return reply(r.rows);
      } catch (e) {
        return reply({ error: (e as Error).message });
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    });

  server.tool("customer_history", "Order history by customer ID or company name (200 rows per call; if 200 come back, call again with a higher offset)",
    { customer: z.string().min(1), offset: z.number().int().min(0).default(0) },
    async ({ customer, offset }) => reply(await query(
      `SELECT c.customer_id, c.company_name, o.order_id, o.order_date::text AS order_date,
         p.product_id, p.product_name, d.quantity, d.unit_price, d.discount
       FROM customers c JOIN orders o USING (customer_id)
       JOIN order_details d USING (order_id) JOIN products p USING (product_id)
       WHERE c.customer_id ILIKE $1 OR c.company_name ILIKE $1
       ORDER BY o.order_date DESC, o.order_id DESC, p.product_id LIMIT 200 OFFSET $2`, [`%${customer}%`, offset])));

  server.tool("top_products", "Top 5 products by quantity sold", async () => reply(await query(
    `SELECT p.product_name, SUM(d.quantity) AS total_sold FROM order_details d
     JOIN products p USING (product_id) GROUP BY p.product_name ORDER BY total_sold DESC LIMIT 5`)));

  server.tool("find_product", "Find a product with price and stock", { name: z.string() },
    async ({ name }) => reply(await query(
      "SELECT product_id, product_name, unit_price, units_in_stock, discontinued FROM products WHERE product_name ILIKE $1",
      [`%${name}%`])));

  server.tool(
    "semantic_search",
    "Find products by meaning using indexed product and category descriptions. Use for descriptive or similarity-based product searches; use SQL tools for exact counts, prices, and stock.",
    { question: z.string().trim().min(1), limit: z.number().int().min(1).max(20).default(5) },
    async ({ question, limit }) => {
      const [embedding] = await embedTexts([question]);
      return reply(await query(
        `SELECT p.product_id, p.product_name, p.unit_price, p.units_in_stock, p.discontinued,
                e.content, 1 - (e.embedding <=> $1::vector) AS similarity
         FROM northwind_embeddings e
         JOIN products p ON p.product_id::text = e.source_id
         WHERE e.source_table = 'products'
         ORDER BY e.embedding <=> $1::vector
         LIMIT $2`,
        [toVectorLiteral(embedding), limit],
      ));
    },
  );
}

export function createServer() {
const server = new McpServer(
  { name: "northwind", version: "1.0.0" },
  { instructions:
      "Before answering or calling ANY other tool for EVERY user message, call check_question and wait for its result. " +
      "Never answer from general knowledge or call another tool before it returns ALLOWED. " +
      "If it returns BLOCKED or CHECK FAILED, stop: do not call SQL, semantic_search, web search, " +
      "or any other tool, and reply only with its refusal/failure message. " +
      "If it returns ALLOWED, answer only from Northwind tools, never from general knowledge or web search. " +
      "Technology, AI, computers, software, programming, science, engineering, and industry questions are always out of scope, " +
      "even when they ask about current trends or are mixed with a database question. " +
      "Use SQL tools for exact database facts and semantic_search for descriptive product matching. " +
      "Use the product and category write tools for catalog changes; they update semantic embeddings automatically. " +
      "Customer updates are limited to address and phone; supplier, territory, and US state records can be added or updated." }
);
registerQuestionCheckTool(server);
registerReadOnlyTools(server);

server.tool("create_product", "Create a Northwind product and index it for semantic search. Confirm with the user first.",
  {
    product_name: z.string().trim().min(1).max(40),
    supplier_id: z.number().int().positive().optional(),
    category_id: z.number().int().positive().optional(),
    quantity_per_unit: z.string().trim().max(20).optional(),
    unit_price: z.number().nonnegative().optional(),
    units_in_stock: z.number().int().nonnegative().optional(),
    units_on_order: z.number().int().nonnegative().optional(),
    reorder_level: z.number().int().nonnegative().optional(),
  },
  async ({ product_name, supplier_id, category_id, quantity_per_unit, unit_price, units_in_stock, units_on_order, reorder_level }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(2)");
      const { product_id } = (await db.query(
        "SELECT COALESCE(MAX(product_id), 0) + 1 AS product_id FROM products",
      )).rows[0];
      const rows = (await db.query(
        `INSERT INTO products
           (product_id, product_name, supplier_id, category_id, quantity_per_unit,
            unit_price, units_in_stock, units_on_order, reorder_level, discontinued)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0)
         RETURNING product_id, product_name, supplier_id, category_id, quantity_per_unit,
                   unit_price, units_in_stock, units_on_order, reorder_level, discontinued`,
        [product_id, product_name, supplier_id ?? null, category_id ?? null, quantity_per_unit ?? null,
         unit_price ?? null, units_in_stock ?? null, units_on_order ?? null, reorder_level ?? null],
      )).rows;
      const embeddings_indexed = await syncProductEmbeddings(db, { productIds: [product_id] });
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("update_product", "Update a Northwind product and refresh its semantic-search embedding. Confirm with the user first.",
  {
    product_id: z.number().int().positive(),
    product_name: z.string().trim().min(1).max(40).optional(),
    supplier_id: z.number().int().positive().optional(),
    category_id: z.number().int().positive().optional(),
    quantity_per_unit: z.string().trim().max(20).optional(),
    unit_price: z.number().finite().nonnegative().optional(),
    units_in_stock: z.number().int().nonnegative().optional(),
    units_on_order: z.number().int().nonnegative().optional(),
    reorder_level: z.number().int().nonnegative().optional(),
    discontinued: z.number().int().min(0).max(1).optional(),
  },
  async args => {
    const fields: { column: string; value: unknown }[] = [
      { column: "product_name", value: args.product_name },
      { column: "supplier_id", value: args.supplier_id },
      { column: "category_id", value: args.category_id },
      { column: "quantity_per_unit", value: args.quantity_per_unit },
      { column: "unit_price", value: args.unit_price },
      { column: "units_in_stock", value: args.units_in_stock },
      { column: "units_on_order", value: args.units_on_order },
      { column: "reorder_level", value: args.reorder_level },
      { column: "discontinued", value: args.discontinued },
    ].filter(field => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "No product fields provided" });

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
      const rows = (await db.query(
        `UPDATE products SET ${setClause} WHERE product_id=$1
         RETURNING product_id, product_name, supplier_id, category_id, quantity_per_unit,
                   unit_price, units_in_stock, units_on_order, reorder_level, discontinued`,
        [args.product_id, ...fields.map(field => field.value)],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Product not found" });
      }
      const embeddings_indexed = await syncProductEmbeddings(db, { productIds: [args.product_id] });
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("create_category", "Create a Northwind product category. Confirm with the user first.",
  {
    category_name: z.string().trim().min(1).max(15),
    description: z.string().trim().max(5000).optional(),
  },
  async ({ category_name, description }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(4)");
      const { category_id } = (await db.query(
        "SELECT COALESCE(MAX(category_id), 0) + 1 AS category_id FROM categories",
      )).rows[0];
      const rows = (await db.query(
        `INSERT INTO categories (category_id, category_name, description)
         VALUES ($1, $2, $3)
         RETURNING category_id, category_name, description`,
        [category_id, category_name, description ?? null],
      )).rows;
      const indexed_products = await syncProductEmbeddings(db, { categoryIds: [rows[0].category_id] });
      await db.query("COMMIT");
      return reply({ ...rows[0], indexed_products });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("update_category", "Update a Northwind category and re-index all products in it. Confirm with the user first.",
  {
    category_id: z.number().int().positive(),
    category_name: z.string().trim().min(1).max(15).optional(),
    description: z.string().trim().max(5000).optional(),
  },
  async args => {
    const fields = [
      { column: "category_name", value: args.category_name },
      { column: "description", value: args.description },
    ].filter((field): field is { column: string; value: string } => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "No category fields provided" });

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
      const rows = (await db.query(
        `UPDATE categories SET ${setClause} WHERE category_id=$1
         RETURNING category_id, category_name, description`,
        [args.category_id, ...fields.map(field => field.value)],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Category not found" });
      }
      const indexed_products = await syncProductEmbeddings(db, { categoryIds: [args.category_id] });
      await db.query("COMMIT");
      return reply({ ...rows[0], indexed_products });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("create_customer", "Create a customer (5 letter ID)",
  {
    customer_id: z.string().trim().length(5),
    company_name: z.string().trim().min(1).max(40),
    address: z.string().trim().max(60).optional(),
    phone: z.string().trim().max(24).optional(),
  },
  async ({ customer_id, company_name, address, phone }) => reply(await query(
    `INSERT INTO customers (customer_id, company_name, address, phone)
     VALUES ($1,$2,$3,$4)
     RETURNING customer_id, company_name, address, phone`,
    [customer_id.toUpperCase(), company_name, address ?? null, phone ?? null])));

server.tool("update_customer", "Update only a customer's address and/or phone.",
  {
    customer_id: z.string().trim().length(5),
    address: z.string().trim().max(60).optional(),
    phone: z.string().trim().max(24).optional(),
  },
  async ({ customer_id, address, phone }) => {
    const fields = [
      { column: "address", value: address },
      { column: "phone", value: phone },
    ].filter((field): field is { column: string; value: string } => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "Provide address and/or phone to update" });

    const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
    const rows = await query(
      `UPDATE customers SET ${setClause} WHERE customer_id=$1
       RETURNING customer_id, company_name, address, phone`,
      [customer_id.toUpperCase(), ...fields.map(field => field.value)],
    );
    return reply(rows[0] ?? { error: "Customer not found" });
  });

server.tool("create_supplier", "Create a supplier. Confirm with the user first.",
  {
    company_name: z.string().trim().min(1).max(40),
    contact_name: z.string().max(30).optional(),
    contact_title: z.string().max(30).optional(),
    address: z.string().max(60).optional(),
    city: z.string().max(15).optional(),
    region: z.string().max(15).optional(),
    postal_code: z.string().max(10).optional(),
    country: z.string().max(15).optional(),
    phone: z.string().max(24).optional(),
    fax: z.string().max(24).optional(),
    homepage: z.string().optional(),
  },
  async ({ company_name, contact_name, contact_title, address, city, region, postal_code, country, phone, fax, homepage }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(3)");
      const { supplier_id } = (await db.query(
        "SELECT COALESCE(MAX(supplier_id), 0) + 1 AS supplier_id FROM suppliers",
      )).rows[0];
      const rows = (await db.query(
        `INSERT INTO suppliers
           (supplier_id, company_name, contact_name, contact_title, address, city, region,
            postal_code, country, phone, fax, homepage)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING supplier_id, company_name, contact_name, contact_title, address, city,
                   region, postal_code, country, phone, fax, homepage`,
        [supplier_id, company_name, contact_name ?? null, contact_title ?? null, address ?? null,
         city ?? null, region ?? null, postal_code ?? null, country ?? null, phone ?? null,
         fax ?? null, homepage ?? null],
      )).rows;
      await db.query("COMMIT");
      return reply(rows[0]);
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("update_supplier", "Update supplier details. Confirm with the user first.",
  {
    supplier_id: z.number().int().positive(),
    company_name: z.string().trim().min(1).max(40).optional(),
    contact_name: z.string().trim().max(30).optional(),
    contact_title: z.string().trim().max(30).optional(),
    address: z.string().trim().max(60).optional(),
    city: z.string().trim().max(15).optional(),
    region: z.string().trim().max(15).optional(),
    postal_code: z.string().trim().max(10).optional(),
    country: z.string().trim().max(15).optional(),
    phone: z.string().trim().max(24).optional(),
    fax: z.string().trim().max(24).optional(),
    homepage: z.string().optional(),
  },
  async args => {
    const fields = [
      { column: "company_name", value: args.company_name },
      { column: "contact_name", value: args.contact_name },
      { column: "contact_title", value: args.contact_title },
      { column: "address", value: args.address },
      { column: "city", value: args.city },
      { column: "region", value: args.region },
      { column: "postal_code", value: args.postal_code },
      { column: "country", value: args.country },
      { column: "phone", value: args.phone },
      { column: "fax", value: args.fax },
      { column: "homepage", value: args.homepage },
    ].filter((field): field is { column: string; value: string } => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "No supplier fields provided" });

    const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
    const rows = await query(
      `UPDATE suppliers SET ${setClause} WHERE supplier_id=$1
       RETURNING supplier_id, company_name, contact_name, contact_title, address, city,
                 region, postal_code, country, phone, fax, homepage`,
      [args.supplier_id, ...fields.map(field => field.value)],
    );
    return reply(rows[0] ?? { error: "Supplier not found" });
  });

server.tool("create_territory", "Create a sales territory. Confirm with the user first.",
  {
    territory_id: z.string().trim().min(1).max(20),
    territory_description: z.string().trim().min(1).max(60),
    region_id: z.number().int().min(1).max(32767),
  },
  async ({ territory_id, territory_description, region_id }) => {
    const rows = await query(
      `INSERT INTO territories (territory_id, territory_description, region_id)
       SELECT $1, $2, region_id FROM region WHERE region_id=$3
       RETURNING territory_id, territory_description, region_id`,
      [territory_id, territory_description, region_id],
    );
    return reply(rows[0] ?? { error: "Region not found" });
  });

server.tool("update_territory", "Update a sales territory. Confirm with the user first.",
  {
    territory_id: z.string().trim().min(1).max(20),
    territory_description: z.string().trim().min(1).max(60).optional(),
    region_id: z.number().int().min(1).max(32767).optional(),
  },
  async ({ territory_id, territory_description, region_id }) => {
    if (region_id !== undefined) {
      const regions = await query("SELECT region_id FROM region WHERE region_id=$1", [region_id]);
      if (regions.length === 0) return reply({ error: "Region not found" });
    }

    const fields = [
      { column: "territory_description", value: territory_description },
      { column: "region_id", value: region_id },
    ].filter(field => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "No territory fields provided" });

    const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
    const rows = await query(
      `UPDATE territories SET ${setClause} WHERE territory_id=$1
       RETURNING territory_id, territory_description, region_id`,
      [territory_id, ...fields.map(field => field.value)],
    );
    return reply(rows[0] ?? { error: "Territory not found" });
  });

server.tool("create_us_states", "Add a US state record. Confirm with the user first.",
  {
    state_id: z.number().int().positive().max(32767),
    state_name: z.string().trim().min(1).max(100),
    state_abbr: z.string().trim().length(2),
    state_region: z.string().trim().max(50),
  },
  async ({ state_id, state_name, state_abbr, state_region }) => reply(await query(
    `INSERT INTO us_states (state_id, state_name, state_abbr, state_region)
     VALUES ($1,$2,$3,$4)
     RETURNING state_id, state_name, state_abbr, state_region`,
    [state_id, state_name, state_abbr.toUpperCase(), state_region])));

server.tool("update_us_states", "Update a US state record. Confirm with the user first.",
  {
    state_id: z.number().int().positive().max(32767),
    state_name: z.string().trim().min(1).max(100).optional(),
    state_abbr: z.string().trim().length(2).optional(),
    state_region: z.string().trim().max(50).optional(),
  },
  async args => {
    const fields = [
      { column: "state_name", value: args.state_name },
      { column: "state_abbr", value: args.state_abbr?.toUpperCase() },
      { column: "state_region", value: args.state_region },
    ].filter(field => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "No US state fields provided" });

    const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
    const rows = await query(
      `UPDATE us_states SET ${setClause} WHERE state_id=$1
       RETURNING state_id, state_name, state_abbr, state_region`,
      [args.state_id, ...fields.map(field => field.value)],
    );
    return reply(rows[0] ?? { error: "US state not found" });
  });

server.tool("update_order_discount", "Set a percentage discount on every line of an order. Confirm with the user first.",
  {
    order_id: z.number().int().positive(),
    discount_percent: z.number().finite().min(0).max(100),
  },
  async ({ order_id, discount_percent }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `UPDATE order_details
         SET discount=$2
         WHERE order_id=$1
         RETURNING product_id, quantity, unit_price, discount`,
        [order_id, discount_percent / 100],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Order not found or has no order lines" });
      }

      const subtotal = rows.reduce(
        (sum, row) => sum + Number(row.unit_price) * Number(row.quantity),
        0,
      );
      const total = rows.reduce(
        (sum, row) => sum + Number(row.unit_price) * Number(row.quantity) * (1 - Number(row.discount)),
        0,
      );
      await db.query("COMMIT");
      return reply({
        order_id,
        discount_percent,
        lines_updated: rows.length,
        subtotal: Number(subtotal.toFixed(2)),
        discount_amount: Number((subtotal - total).toFixed(2)),
        total: Number(total.toFixed(2)),
      });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("update_customer_phone", "Update a customer's phone",
  { customer_id: z.string(), phone: z.string().max(24) },
  async ({ customer_id, phone }) => {
    const rows = await query(
      "UPDATE customers SET phone=$2 WHERE customer_id=$1 RETURNING customer_id, company_name, phone",
      [customer_id.toUpperCase(), phone]);
    return reply(rows[0] ?? { error: "Customer not found" });
  });

server.tool("update_product_unit_price", "Update a product's unit price and refresh its semantic-search embedding. Confirm with the user first.",
  {
    product_id: z.number().int().positive(),
    unit_price: z.number().finite().nonnegative(),
  },
  async ({ product_id, unit_price }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        "UPDATE products SET unit_price=$2 WHERE product_id=$1 RETURNING product_id, product_name, unit_price",
        [product_id, unit_price],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Product not found" });
      }
      const embeddings_indexed = await syncProductEmbeddings(db, { productIds: [product_id] });
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

server.tool("create_employee", "Create an employee. Confirm with the user first.",
  {
    employee_id: z.number().int().positive(),
    last_name: z.string().trim().min(1).max(20),
    first_name: z.string().trim().min(1).max(10),
    title: z.string().trim().max(30).optional(),
    title_of_courtesy: z.string().trim().max(25).optional(),
    birth_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    hire_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    address: z.string().trim().max(60).optional(),
    city: z.string().trim().max(15).optional(),
    region: z.string().trim().max(15).optional(),
    postal_code: z.string().trim().max(10).optional(),
    country: z.string().trim().max(15).optional(),
    home_phone: z.string().trim().max(24).optional(),
    extension: z.string().trim().max(4).optional(),
    notes: z.string().optional(),
    reports_to: z.number().int().positive().optional(),
    photo_path: z.string().trim().max(255).optional(),
  },
  async ({ employee_id, last_name, first_name, title, title_of_courtesy, birth_date, hire_date,
    address, city, region, postal_code, country, home_phone, extension, notes, reports_to, photo_path }) => {
    if (reports_to === employee_id) return reply({ error: "An employee cannot report to themselves" });
    if (reports_to) {
      const manager = await query("SELECT employee_id FROM employees WHERE employee_id=$1", [reports_to]);
      if (manager.length === 0) return reply({ error: "Reporting manager not found" });
    }
    const rows = await query(
      `INSERT INTO employees
        (employee_id, last_name, first_name, title, title_of_courtesy, birth_date, hire_date,
         address, city, region, postal_code, country, home_phone, extension, notes, reports_to, photo_path)
       VALUES ($1,$2,$3,$4,$5,$6::date,$7::date,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING employee_id, last_name, first_name, title, title_of_courtesy, birth_date,
                 hire_date, address, city, region, postal_code, country, home_phone,
                 extension, notes, reports_to, photo_path`,
      [employee_id, last_name, first_name, title ?? null, title_of_courtesy ?? null,
       birth_date ?? null, hire_date ?? null, address ?? null, city ?? null, region ?? null,
       postal_code ?? null, country ?? null, home_phone ?? null, extension ?? null,
       notes ?? null, reports_to ?? null, photo_path ?? null],
    );
    return reply(rows[0]);
  });

server.tool("update_employee", "Update employee details. Confirm with the user first.",
  {
    employee_id: z.number().int().positive(),
    last_name: z.string().trim().min(1).max(20).optional(),
    first_name: z.string().trim().min(1).max(10).optional(),
    title: z.string().trim().max(30).optional(),
    title_of_courtesy: z.string().trim().max(25).optional(),
    birth_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    hire_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    address: z.string().trim().max(60).optional(),
    city: z.string().trim().max(15).optional(),
    region: z.string().trim().max(15).optional(),
    postal_code: z.string().trim().max(10).optional(),
    country: z.string().trim().max(15).optional(),
    home_phone: z.string().trim().max(24).optional(),
    extension: z.string().trim().max(4).optional(),
    notes: z.string().optional(),
    reports_to: z.number().int().positive().optional(),
    photo_path: z.string().trim().max(255).optional(),
  },
  async (args) => {
    if (args.reports_to === args.employee_id) return reply({ error: "An employee cannot report to themselves" });
    if (args.reports_to) {
      const manager = await query("SELECT employee_id FROM employees WHERE employee_id=$1", [args.reports_to]);
      if (manager.length === 0) return reply({ error: "Reporting manager not found" });
    }
    const fields: { column: string; value: unknown }[] = [
      { column: "last_name", value: args.last_name },
      { column: "first_name", value: args.first_name },
      { column: "title", value: args.title },
      { column: "title_of_courtesy", value: args.title_of_courtesy },
      { column: "birth_date", value: args.birth_date },
      { column: "hire_date", value: args.hire_date },
      { column: "address", value: args.address },
      { column: "city", value: args.city },
      { column: "region", value: args.region },
      { column: "postal_code", value: args.postal_code },
      { column: "country", value: args.country },
      { column: "home_phone", value: args.home_phone },
      { column: "extension", value: args.extension },
      { column: "notes", value: args.notes },
      { column: "reports_to", value: args.reports_to },
      { column: "photo_path", value: args.photo_path },
    ].filter(field => field.value !== undefined);

    if (fields.length === 0) return reply({ error: "No employee fields provided" });

    const setClause = fields.map((field, index) =>
      `${field.column}=$${index + 2}${field.column === "birth_date" || field.column === "hire_date" ? "::date" : ""}`,
    ).join(", ");
    const values = fields.map(field => field.value);
    const rows = await query(
      `UPDATE employees SET ${setClause} WHERE employee_id=$1
       RETURNING employee_id, last_name, first_name, title, title_of_courtesy, birth_date,
                 hire_date, address, city, region, postal_code, country, home_phone,
                 extension, notes, reports_to, photo_path`,
      [args.employee_id, ...values],
    );
    return reply(rows[0] ?? { error: "Employee not found" });
  });

server.tool("create_order", "Create a one-product order and reduce stock. Confirm with the user first.",
  { customer_id: z.string(), product_id: z.number().int(), quantity: z.number().int().positive() },
  async ({ customer_id, product_id, quantity }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(1)");
      const p = (await db.query(
        `UPDATE products SET units_in_stock = units_in_stock - $2
         WHERE product_id=$1 AND discontinued=0 AND units_in_stock >= $2 RETURNING unit_price`,
        [product_id, quantity])).rows[0];
      if (!p) throw new Error("Not enough stock or product unavailable");
      const { order_id } = (await db.query(
        `INSERT INTO orders (order_id, customer_id, order_date)
         SELECT COALESCE(MAX(order_id),0)+1, $1, current_date FROM orders RETURNING order_id`,
        [customer_id.toUpperCase()])).rows[0];
      await db.query(
        "INSERT INTO order_details (order_id, product_id, unit_price, quantity, discount) VALUES ($1,$2,$3,$4,0)",
        [order_id, product_id, p.unit_price, quantity]);
      await db.query("COMMIT");
      return reply({ order_id, total: Number((p.unit_price * quantity).toFixed(2)) });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

return server;
}
