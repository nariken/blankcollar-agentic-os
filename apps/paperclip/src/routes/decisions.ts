/**
 * Phase MOP-202: Decision Layer Routes
 *
 *   GET  /api/goals/:id/decision-record
 *   POST /api/goals/:id/decision-record
 *   GET  /api/decisions (list all organizational decision records)
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { audit } from "../audit.js";
import { withOrgScope } from "../db.js";
import { resolveCallerScope } from "../scope.js";

const AlternativeSchema = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string().optional(),
});

const TradeoffSchema = z.object({
  key: z.string(),
  pros: z.array(z.string()).default([]),
  cons: z.array(z.string()).default([]),
  cost_estimate: z.string().optional(),
});

const DecisionRecordUpsertSchema = z.object({
  context_md: z.string().optional(),
  alternatives: z.array(AlternativeSchema).optional(),
  tradeoffs: z.array(TradeoffSchema).optional(),
  chosen_option: z.string().nullable().optional(),
  decision_reason: z.string().nullable().optional(),
  evaluation_md: z.string().nullable().optional(),
});

export type DecisionRecordRow = {
  id: string;
  org_id: string;
  goal_id: string;
  context_md: string;
  alternatives: unknown;
  tradeoffs: unknown;
  chosen_option: string | null;
  decision_reason: string | null;
  evaluation_md: string | null;
  created_at: string;
  updated_at: string;
};

export async function decisionRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/goals/:id/decision-record
  app.get<{ Params: { id: string } }>(
    "/api/goals/:id/decision-record",
    async (req, reply) => {
      const scope = await resolveCallerScope(req);
      const result = await withOrgScope(scope.org_id, async (client) => {
        const { rows } = await client.query<DecisionRecordRow>(
          `SELECT id, org_id, goal_id, context_md, alternatives, tradeoffs,
                  chosen_option, decision_reason, evaluation_md, created_at, updated_at
             FROM ops.decision_record
            WHERE goal_id = $1 AND org_id = $2`,
          [req.params.id, scope.org_id],
        );
        return rows[0] ?? null;
      });
      return reply.send({ decision_record: result });
    },
  );

  // POST /api/goals/:id/decision-record
  app.post<{ Params: { id: string } }>(
    "/api/goals/:id/decision-record",
    async (req, reply) => {
      const parsed = DecisionRecordUpsertSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_body", details: parsed.error.flatten() });
      }

      const scope = await resolveCallerScope(req);
      const data = parsed.data;

      const result = await withOrgScope(scope.org_id, async (client) => {
        const { rows } = await client.query<DecisionRecordRow>(
          `INSERT INTO ops.decision_record
             (org_id, goal_id, context_md, alternatives, tradeoffs, chosen_option, decision_reason, evaluation_md)
           VALUES
             ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)
           ON CONFLICT (goal_id) DO UPDATE SET
             context_md = COALESCE(EXCLUDED.context_md, ops.decision_record.context_md),
             alternatives = COALESCE(EXCLUDED.alternatives, ops.decision_record.alternatives),
             tradeoffs = COALESCE(EXCLUDED.tradeoffs, ops.decision_record.tradeoffs),
             chosen_option = COALESCE(EXCLUDED.chosen_option, ops.decision_record.chosen_option),
             decision_reason = COALESCE(EXCLUDED.decision_reason, ops.decision_record.decision_reason),
             evaluation_md = COALESCE(EXCLUDED.evaluation_md, ops.decision_record.evaluation_md),
             updated_at = now()
           RETURNING id, org_id, goal_id, context_md, alternatives, tradeoffs,
                     chosen_option, decision_reason, evaluation_md, created_at, updated_at`,
          [
            scope.org_id,
            req.params.id,
            data.context_md ?? "",
            JSON.stringify(data.alternatives ?? []),
            JSON.stringify(data.tradeoffs ?? []),
            data.chosen_option ?? null,
            data.decision_reason ?? null,
            data.evaluation_md ?? null,
          ],
        );

        const rec = rows[0]!;

        await audit(
          {
            scope,
            action: "decision_record.upsert",
            target_type: "decision_record",
            target_id: rec.id,
            metadata: { goal_id: req.params.id, chosen_option: rec.chosen_option },
          },
          client,
        );

        return rec;
      });

      return reply.send({ decision_record: result });
    },
  );

  // GET /api/decisions — list all decision records in the org
  app.get("/api/decisions", async (req, reply) => {
    const scope = await resolveCallerScope(req);
    const result = await withOrgScope(scope.org_id, async (client) => {
      const { rows } = await client.query<DecisionRecordRow>(
        `SELECT d.id, d.org_id, d.goal_id, d.context_md, d.alternatives, d.tradeoffs,
                d.chosen_option, d.decision_reason, d.evaluation_md, d.created_at, d.updated_at
           FROM ops.decision_record d
           JOIN ops.goal g ON g.id = d.goal_id
          WHERE d.org_id = $1
          ORDER BY d.updated_at DESC
          LIMIT 100`,
        [scope.org_id],
      );
      return rows;
    });
    return reply.send({ decisions: result });
  });
}
