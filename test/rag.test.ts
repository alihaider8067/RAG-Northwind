// import assert from "node:assert/strict";
// import { test } from "node:test";
// import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// test("the guarded MCP server exposes database write tools without Claude API credentials", async () => {
//   const env = {
//     LLM_BASE_URL: process.env.LLM_BASE_URL,
//     LLM_API_KEY: process.env.LLM_API_KEY,
//     LLM_MODEL: process.env.LLM_MODEL,
//     ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
//     ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
//   };
//   process.env.LLM_BASE_URL = "https://guardrail.test/v1";
//   process.env.LLM_API_KEY = "test-key";
//   process.env.LLM_MODEL = "guardrail-test";
//   delete process.env.ANTHROPIC_API_KEY;
//   delete process.env.ANTHROPIC_MODEL;

//   const originalFetch = globalThis.fetch;
//   const poolModule = await import("../src/tools.ts");
//   const originalPoolQuery = Object.getOwnPropertyDescriptor(poolModule.pool, "query");
//   const queries: Array<{ sql: string; params: unknown[] }> = [];
//   globalThis.fetch = async input => {
//     const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
//     assert.equal(url, "https://guardrail.test/v1/chat/completions");
//     return new Response(JSON.stringify({
//       choices: [{ message: { content: "YES" } }],
//     }), { status: 200, headers: { "Content-Type": "application/json" } });
//   };
//   Object.defineProperty(poolModule.pool, "query", {
//     configurable: true,
//     value: async (sql: string, params: unknown[] = []) => {
//       queries.push({ sql, params });
//       return {
//         rows: [{
//           customer_id: "ALFKI",
//           company_name: "Alfreds Futterkiste",
//           order_id: 10643,
//           order_date: "1997-08-25",
//           product_id: 28,
//           product_name: "Rössle Sauerkraut",
//           quantity: 15,
//           unit_price: "45.60",
//           discount: 0,
//         }],
//       };
//     },
//   });

//   const ragServerModule = await import("../src/rag.ts");
//   const server = ragServerModule.createRagMcpServer();
//   const client = new Client({ name: "test-client", version: "1.0.0" });
//   const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();

//   try {
//     await server.connect(serverTransport);
//     await client.connect(clientTransport);

//     const listed = await client.listTools();
//     assert.ok(listed.tools.some(tool => tool.name === "create_us_states"));

//     const check = await client.callTool({
//       name: "check_question",
//       arguments: { question: "Show the order history for customer ID ALFKI." },
//     });
//     assert.match(check.content[0]?.type === "text" ? check.content[0].text : "", /^ALLOWED/);

//     const history = await client.callTool({
//       name: "customer_history",
//       arguments: { customer: "ALFKI" },
//     });
//     assert.equal(history.content[0]?.type, "text");
//     if (history.content[0]?.type !== "text") throw new Error("Expected text result from MCP");
//     assert.deepEqual(JSON.parse(history.content[0].text), [{
//       customer_id: "ALFKI",
//       company_name: "Alfreds Futterkiste",
//       order_id: 10643,
//       order_date: "1997-08-25",
//       product_id: 28,
//       product_name: "Rössle Sauerkraut",
//       quantity: 15,
//       unit_price: "45.60",
//       discount: 0,
//     }]);
//     assert.match(queries[0].sql, /FROM customers c JOIN orders o/);
//     assert.deepEqual(queries[0].params, ["%ALFKI%", 0]);

//     await client.callTool({
//       name: "create_us_states",
//       arguments: {
//         state_id: 53,
//         state_name: "India",
//         state_abbr: "IN",
//         state_region: "Asia",
//       },
//     });
//     assert.match(queries[1].sql, /INSERT INTO us_states/);
//     assert.deepEqual(queries[1].params, [53, "India", "IN", "Asia"]);
//   } finally {
//     await Promise.allSettled([client.close(), server.close()]);
//     globalThis.fetch = originalFetch;
//     if (originalPoolQuery) Object.defineProperty(poolModule.pool, "query", originalPoolQuery);
//     else Reflect.deleteProperty(poolModule.pool, "query");
//     for (const [name, value] of Object.entries(env)) {
//       if (value === undefined) delete process.env[name];
//       else process.env[name] = value;
//     }
//   }
// });
