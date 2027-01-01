
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pg from "pg";
import { z } from "zod";
import { isRelated } from "./check.js";
import { embedTexts, toVectorLiteral } from "./embeddings.js";
import {
  RAG_TABLES,
  syncCategoryEmbeddings,
  syncCustomerEmbeddings,
  syncEmployeeEmbeddings,
  syncOrderEmbeddings,
  syncProductEmbeddings,
  syncSupplierEmbeddings,
  syncTerritoryEmbeddings,
  syncUsStateEmbeddings,
} from "./catalog-index.js";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", e => console.error(e.message));
export const query = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
const reply = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

const CHECK_TOKEN_TTL_MS = 2 * 60 * 1000;
const CHECK_REQUIRED_TEXT =
  "CHECK REQUIRED. Do not skip check_question. Call check_question first with the user's exact current message and wait for its result. If it returns ALLOWED, pass the returned check_token to this tool.";
const checkSecret = process.env.AUTH_SECRET || randomBytes(32).toString("hex");
const revokedBeforeByScope = new Map<string, number>();

type CheckTokenPayload = { scope: string; iat: number; exp: number; jti: string };
type ToolTextResponse = { content: { type: "text"; text: string }[] };
type ToolExtra = { authInfo?: { clientId?: string; extra?: Record<string, unknown> } };

const scopeFromExtra = (extra?: ToolExtra): string => {
  const clientId = extra?.authInfo?.clientId;
  const user = extra?.authInfo?.extra?.user;
  return clientId ? `${clientId}:${String(user ?? "")}` : "stdio";
};

const signPayload = (encodedPayload: string): string =>
  createHmac("sha256", checkSecret).update(encodedPayload).digest("base64url");

function issueCheckToken(scope: string): string {
  const lastRevoked = revokedBeforeByScope.get(scope) ?? 0;
  const iat = Math.max(Date.now(), lastRevoked + 1);
  const payload: CheckTokenPayload = {
    scope,
    iat,
    exp: iat + CHECK_TOKEN_TTL_MS,
    jti: randomUUID(),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${signPayload(encoded)}`;
}

function revokeCheckTokens(scope: string): void {
  const lastRevoked = revokedBeforeByScope.get(scope) ?? 0;
  revokedBeforeByScope.set(scope, Math.max(Date.now(), lastRevoked));
}

function verifyCheckToken(token: unknown, scope: string): boolean {
  if (typeof token !== "string") return false;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return false;
  const encoded = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = signPayload(encoded);
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return false;

  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as CheckTokenPayload;
    if (payload.scope !== scope) return false;
    if (typeof payload.exp !== "number" || payload.exp <= Date.now()) return false;
    const revokedBefore = revokedBeforeByScope.get(scope);
    if (revokedBefore !== undefined && payload.iat <= revokedBefore) return false;
    return true;
  } catch {
    return false;
  }
}

function registerGuardedTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  paramsSchema: S,
  handler: (args: z.objectOutputType<S, z.ZodTypeAny>) => Promise<ToolTextResponse>,
) {
  const schema = {
    ...paramsSchema,
    check_token: z.string().optional().describe("Approval token returned by check_question when ALLOWED"),
  } as z.ZodRawShape;

  server.tool(
    name,
    `${description} Requires check_token returned by check_question.`,
    schema,
    async (args: Record<string, unknown>, extra: ToolExtra) => {
      if (!verifyCheckToken(args.check_token, scopeFromExtra(extra))) {
        return { content: [{ type: "text" as const, text: CHECK_REQUIRED_TEXT }] };
      }
      return handler(args as z.objectOutputType<S, z.ZodTypeAny>);
    },
  );
}

export function registerQuestionCheckTool(server: McpServer) {
  server.tool(
  "check_question",
  "MANDATORY FIRST TOOL for EVERY user message: call this tool with the exact current user message and wait for its result before answering or calling any other tool, including web search. If client approval is requested, ask the user to approve this tool call and then wait for the tool result; the approval prompt itself is not a check result. Only requests to read or change Northwind business records are allowed. Technology, AI, computers, software, programming, science, engineering, industry trends, RAG, embeddings, MCP, this server, weather, and all other non-database topics must be BLOCKED, including mixed requests. After BLOCKED or CHECK FAILED, do not use any other tool and reply only with its refusal/failure message. When ALLOWED, pass the returned check_token to every Northwind tool call for this message. If this tool is unavailable, approval is denied, or it has not been called for the current message, do not answer.",
  {
    question: z.string().describe("The user's current message"),
    history: z.array(z.string()).default([]).describe("Up to 3 earlier user messages"),
  },
  async ({ question, history }, extra: ToolExtra) => {
    const scope = scopeFromExtra(extra);
    let text = "BLOCKED. Reply only: I can only answer questions about the database.";
    try {
      if (await isRelated(question, history)) {
        const token = issueCheckToken(scope);
        text = `ALLOWED. Answer using only the northwind tools. Pass check_token="${token}" to every Northwind tool call for this message.`;
      } else {
        revokeCheckTokens(scope);
      }
    } catch (e) {
      revokeCheckTokens(scope);
      console.error((e as Error).message);
      text = "CHECK FAILED. Do not answer. Say the question could not be checked.";
    }
    return { content: [{ type: "text" as const, text }] };
  });
}

export function registerReadOnlyTools(server: McpServer) {
  registerGuardedTool(server, "get_schema", "List all database tables and columns", {}, async () => reply(await query(
    `SELECT table_name, string_agg(column_name, ', ' ORDER BY ordinal_position) AS columns
     FROM information_schema.columns WHERE table_schema='public' AND table_name <> 'app_users'
     GROUP BY table_name ORDER BY table_name`)));

  registerGuardedTool(server, "run_select", "Read any database data with one SELECT query (max 200 rows, use offset for more)",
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

  registerGuardedTool(server, "customer_history", "Order history by customer ID or company name (200 rows per call; if 200 come back, call again with a higher offset)",
    { customer: z.string().min(1), offset: z.number().int().min(0).default(0) },
    async ({ customer, offset }) => reply(await query(
      `SELECT c.customer_id, c.company_name, o.order_id, o.order_date::text AS order_date,
         p.product_id, p.product_name, d.quantity, d.unit_price, d.discount
       FROM customers c JOIN orders o USING (customer_id)
       JOIN order_details d USING (order_id) JOIN products p USING (product_id)
       WHERE c.customer_id ILIKE $1 OR c.company_name ILIKE $1
       ORDER BY o.order_date DESC, o.order_id DESC, p.product_id LIMIT 200 OFFSET $2`, [`%${customer}%`, offset])));

  registerGuardedTool(server, "top_products", "Top 5 products by quantity sold", {}, async () => reply(await query(
    `SELECT p.product_name, SUM(d.quantity) AS total_sold FROM order_details d
     JOIN products p USING (product_id) GROUP BY p.product_name ORDER BY total_sold DESC LIMIT 5`)));

  registerGuardedTool(server, "find_product", "Find a product with price and stock", { name: z.string() },
    async ({ name }) => reply(await query(
      "SELECT product_id, product_name, unit_price, units_in_stock, discontinued FROM products WHERE product_name ILIKE $1",
      [`%${name}%`])));

  registerGuardedTool(
    server,
    "semantic_search",
    "RAG search across the indexed Northwind database (products, categories, customers, suppliers, employees, shippers, region, territories, us_states, orders). Use for general, descriptive, or similarity-based database questions; use SQL tools for exact IDs, counts, sums, rankings, and writes.",
    {
      question: z.string().trim().min(1),
      tables: z.array(z.enum(RAG_TABLES)).optional().describe("Optional filter to restrict search to specific Northwind tables"),
      limit: z.number().int().min(1).max(20).default(5),
      min_similarity: z.number().min(0).max(1).default(0.25).describe("Minimum cosine similarity threshold"),
    },
    async ({ question, tables, limit, min_similarity }) => {
      const [embedding] = await embedTexts([question]);
      const targetTables = tables && tables.length > 0 ? tables : [...RAG_TABLES];
      const rows = await query(
        `SELECT source_table, source_id, content, metadata,
                1 - (embedding <=> $1::vector) AS similarity
         FROM northwind_embeddings
         WHERE source_table = ANY($2::text[])
           AND source_table <> 'app_users'
           AND 1 - (embedding <=> $1::vector) >= $3
         ORDER BY embedding <=> $1::vector
         LIMIT $4`,
        [toVectorLiteral(embedding), targetTables, min_similarity, limit],
      );
      if (rows.length === 0) {
        return reply({ matches: [], message: "No matching records found in the Northwind database." });
      }
      return reply(rows);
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
      "If it returns ALLOWED, pass the returned check_token to every Northwind tool call and answer only from Northwind tools, never from general knowledge or web search. " +
      "Technology, AI, computers, software, programming, science, engineering, and industry questions are always out of scope, " +
      "even when they ask about current trends or are mixed with a database question. " +
      "Use semantic_search (RAG) for general, descriptive, or similarity-based questions across the Northwind database. " +
      "Use SQL tools for exact IDs, counts, sums, rankings, and aggregations, and use write tools for creating or updating records (they refresh RAG embeddings automatically). " +
      "Customer updates are limited to address and phone; supplier, territory, employee, product, category, and US state records can be added or updated." }
);
registerQuestionCheckTool(server);
registerReadOnlyTools(server);

registerGuardedTool(server, "create_product", "Create a Northwind product and index it for semantic search. Confirm with the user first.",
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

registerGuardedTool(server, "update_product", "Update a Northwind product and refresh its semantic-search embedding. Confirm with the user first.",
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

registerGuardedTool(server, "create_category", "Create a Northwind product category. Confirm with the user first.",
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
      const embeddings_indexed =
        (await syncCategoryEmbeddings(db, [rows[0].category_id])) +
        (await syncProductEmbeddings(db, { categoryIds: [rows[0].category_id] }));
      await db.query("COMMIT");
      return reply({ ...rows[0], indexed_records: embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_category", "Update a Northwind category and re-index all products in it. Confirm with the user first.",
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
      const indexed_records =
        (await syncCategoryEmbeddings(db, [args.category_id])) +
        (await syncProductEmbeddings(db, { categoryIds: [args.category_id] }));
      await db.query("COMMIT");
      return reply({ ...rows[0], indexed_records });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "create_customer", "Create a customer (5 letter ID)",
  {
    customer_id: z.string().trim().length(5),
    company_name: z.string().trim().min(1).max(40),
    address: z.string().trim().max(60).optional(),
    phone: z.string().trim().max(24).optional(),
  },
  async ({ customer_id, company_name, address, phone }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `INSERT INTO customers (customer_id, company_name, address, phone)
         VALUES ($1,$2,$3,$4)
         RETURNING customer_id, company_name, address, phone`,
        [customer_id.toUpperCase(), company_name, address ?? null, phone ?? null],
      )).rows;
      const embeddings_indexed = await syncCustomerEmbeddings(db, [rows[0].customer_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_customer", "Update only a customer's address and/or phone.",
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
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `UPDATE customers SET ${setClause} WHERE customer_id=$1
         RETURNING customer_id, company_name, address, phone`,
        [customer_id.toUpperCase(), ...fields.map(field => field.value)],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Customer not found" });
      }
      const embeddings_indexed = await syncCustomerEmbeddings(db, [rows[0].customer_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "create_supplier", "Create a supplier. Confirm with the user first.",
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
      const embeddings_indexed = await syncSupplierEmbeddings(db, [supplier_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_supplier", "Update supplier details. Confirm with the user first.",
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
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `UPDATE suppliers SET ${setClause} WHERE supplier_id=$1
         RETURNING supplier_id, company_name, contact_name, contact_title, address, city,
                   region, postal_code, country, phone, fax, homepage`,
        [args.supplier_id, ...fields.map(field => field.value)],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Supplier not found" });
      }
      const embeddings_indexed =
        (await syncSupplierEmbeddings(db, [args.supplier_id])) +
        (await syncProductEmbeddings(db, { supplierIds: [args.supplier_id] }));
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "create_territory", "Create a sales territory. Confirm with the user first.",
  {
    territory_id: z.string().trim().min(1).max(20),
    territory_description: z.string().trim().min(1).max(60),
    region_id: z.number().int().min(1).max(32767),
  },
  async ({ territory_id, territory_description, region_id }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `INSERT INTO territories (territory_id, territory_description, region_id)
         SELECT $1, $2, region_id FROM region WHERE region_id=$3
         RETURNING territory_id, territory_description, region_id`,
        [territory_id, territory_description, region_id],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Region not found" });
      }
      const embeddings_indexed = await syncTerritoryEmbeddings(db, [rows[0].territory_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_territory", "Update a sales territory. Confirm with the user first.",
  {
    territory_id: z.string().trim().min(1).max(20),
    territory_description: z.string().trim().min(1).max(60).optional(),
    region_id: z.number().int().min(1).max(32767).optional(),
  },
  async ({ territory_id, territory_description, region_id }) => {
    const fields = [
      { column: "territory_description", value: territory_description },
      { column: "region_id", value: region_id },
    ].filter(field => field.value !== undefined);
    if (fields.length === 0) return reply({ error: "No territory fields provided" });

    const setClause = fields.map((field, index) => `${field.column}=$${index + 2}`).join(", ");
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      if (region_id !== undefined) {
        const regions = (await db.query("SELECT region_id FROM region WHERE region_id=$1", [region_id])).rows;
        if (regions.length === 0) {
          await db.query("ROLLBACK");
          return reply({ error: "Region not found" });
        }
      }
      const rows = (await db.query(
        `UPDATE territories SET ${setClause} WHERE territory_id=$1
         RETURNING territory_id, territory_description, region_id`,
        [territory_id, ...fields.map(field => field.value)],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Territory not found" });
      }
      const embeddings_indexed = await syncTerritoryEmbeddings(db, [rows[0].territory_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "create_us_states", "Add a US state record. Confirm with the user first.",
  {
    state_id: z.number().int().positive().max(32767),
    state_name: z.string().trim().min(1).max(100),
    state_abbr: z.string().trim().length(2),
    state_region: z.string().trim().max(50),
  },
  async ({ state_id, state_name, state_abbr, state_region }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `INSERT INTO us_states (state_id, state_name, state_abbr, state_region)
         VALUES ($1,$2,$3,$4)
         RETURNING state_id, state_name, state_abbr, state_region`,
        [state_id, state_name, state_abbr.toUpperCase(), state_region],
      )).rows;
      const embeddings_indexed = await syncUsStateEmbeddings(db, [rows[0].state_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_us_states", "Update a US state record. Confirm with the user first.",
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
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `UPDATE us_states SET ${setClause} WHERE state_id=$1
         RETURNING state_id, state_name, state_abbr, state_region`,
        [args.state_id, ...fields.map(field => field.value)],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "US state not found" });
      }
      const embeddings_indexed = await syncUsStateEmbeddings(db, [rows[0].state_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_order_discount", "Set a percentage discount on every line of an order. Confirm with the user first.",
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
      const embeddings_indexed = await syncOrderEmbeddings(db, [order_id]);
      await db.query("COMMIT");
      return reply({
        order_id,
        discount_percent,
        lines_updated: rows.length,
        subtotal: Number(subtotal.toFixed(2)),
        discount_amount: Number((subtotal - total).toFixed(2)),
        total: Number(total.toFixed(2)),
        embeddings_indexed,
      });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_customer_phone", "Update a customer's phone",
  { customer_id: z.string(), phone: z.string().max(24) },
  async ({ customer_id, phone }) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        "UPDATE customers SET phone=$2 WHERE customer_id=$1 RETURNING customer_id, company_name, phone",
        [customer_id.toUpperCase(), phone],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Customer not found" });
      }
      const embeddings_indexed = await syncCustomerEmbeddings(db, [rows[0].customer_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_product_unit_price", "Update a product's unit price and refresh its semantic-search embedding. Confirm with the user first.",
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

registerGuardedTool(server, "create_employee", "Create an employee. Confirm with the user first.",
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
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      if (reports_to) {
        const manager = (await db.query("SELECT employee_id FROM employees WHERE employee_id=$1", [reports_to])).rows;
        if (manager.length === 0) {
          await db.query("ROLLBACK");
          return reply({ error: "Reporting manager not found" });
        }
      }
      const rows = (await db.query(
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
      )).rows;
      const embeddings_indexed = await syncEmployeeEmbeddings(db, [rows[0].employee_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "update_employee", "Update employee details. Confirm with the user first.",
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
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const rows = (await db.query(
        `UPDATE employees SET ${setClause} WHERE employee_id=$1
         RETURNING employee_id, last_name, first_name, title, title_of_courtesy, birth_date,
                   hire_date, address, city, region, postal_code, country, home_phone,
                   extension, notes, reports_to, photo_path`,
        [args.employee_id, ...values],
      )).rows;
      if (rows.length === 0) {
        await db.query("ROLLBACK");
        return reply({ error: "Employee not found" });
      }
      const embeddings_indexed = await syncEmployeeEmbeddings(db, [rows[0].employee_id]);
      await db.query("COMMIT");
      return reply({ ...rows[0], embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

registerGuardedTool(server, "create_order", "Create a one-product order and reduce stock. Confirm with the user first.",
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
      const embeddings_indexed =
        (await syncOrderEmbeddings(db, [order_id])) +
        (await syncProductEmbeddings(db, { productIds: [product_id] }));
      await db.query("COMMIT");
      return reply({ order_id, total: Number((p.unit_price * quantity).toFixed(2)), embeddings_indexed });
    } catch (e) {
      await db.query("ROLLBACK");
      return reply({ error: (e as Error).message });
    } finally {
      db.release();
    }
  });

return server;
}
