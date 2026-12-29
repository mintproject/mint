import { Router } from "express";
import type { UnifiedExecutionService } from "@/api/api-v1/services/unifiedExecutionService";
import { sendError } from "./graph";

/** The service methods the routes call. Their answers are sent as JSON, so any shape will do. */
type UpdateRoutes = {
    [Method in "previewThreadModelUpdate" | "updateThreadModel"]?: (
        ...args: Parameters<UnifiedExecutionService[Method]>
    ) => Promise<unknown>;
};

/** Moving a thread's retired model to the version that replaced it. */
export default function (service: UpdateRoutes) {
    const router = Router();

    /**
     * @openapi
     * /threads/{id}/models/{thread_model_id}/update:
     *   get:
     *     summary: Preview moving a thread's model to the version that replaced it.
     *     description: >
     *       Writes nothing. Follows the model's configuration along `replaced_by` to the first one that
     *       is not retired (at most 10 hops; every hop readable by the caller, with the same owner and
     *       software), and answers `{update: null}` when there is none. Otherwise
     *       `{update: {from, to, kept, check, dropped, defaulted, needs, new_secrets, plan_hash}}`.
     *       `from` is `{id, label}`; `to` is `{id, label, owner, pieces: [{id, label}]}`. Each list holds
     *       items `{kind, name, to_name?, reason?}`, `kind` being input, setting, link, edit or output.
     *       `check` holds matches the user must confirm (reason `matched_by_variable` or `type_changed`),
     *       `dropped` what does not carry over (`no_match` or `tie`), `defaulted` settings that fall back
     *       to the new default (`value_rejected` or `new_setting`), and `needs` required inputs and
     *       settings nothing fills (`required`). `new_secrets` are saved credentials the new version
     *       asks for that the old did not. `plan_hash` goes back with the POST.
     *     operationId: previewThreadModelUpdate
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *       - in: path
     *         name: thread_model_id
     *         required: true
     *         schema: { type: string }
     *     responses:
     *       200:
     *         description: "The preview, or {update: null}."
     *         content:
     *           application/json:
     *             schema: { type: object, additionalProperties: true }
     *       401:
     *         description: Authorization required.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       404:
     *         description: The thread has no such model, or the caller may not read it (THREAD_MODEL_NOT_FOUND).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.get("/:id/models/:threadModelId/update", async (req, res) => {
        try {
            const result = await service.previewThreadModelUpdate!(
                req.params.id,
                req.params.threadModelId,
                req.headers.authorization
            );
            res.setHeader("Cache-Control", "private, no-store");
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    /**
     * @openapi
     * /threads/{id}/models/{thread_model_id}/update:
     *   post:
     *     summary: Move a thread's model to the version that replaced it.
     *     description: >
     *       Keeps the thread model's id and run history, and carries over data bindings, settings, graph
     *       links and edits wherever they still fit (see the preview). The caller must be able to change
     *       the thread. Everything is written in one transaction with the caller's token; the model's
     *       execution summary counts are reset and its saved adapter plans dropped. Answers
     *       `{thread_model_id, from: {id, label}, to: {id, label}, graph, gaps}`; `gaps` are the required
     *       inputs the adapter's check-only plan finds unfilled, as when a graph is saved. A graph with
     *       gaps is a valid saved state, so nothing is rolled back.
     *
     *       Refusals: 403 UPDATE_TARGET_FORBIDDEN (`to` is unreadable, or has another owner or software);
     *       409 UPDATE_TARGET_CHANGED (`to` is not the end of the chain now, or the thread already has
     *       it); 409 THREAD_RUN_ACTIVE (a run of the thread is open, a stalled one included); 409
     *       PLAN_CHANGED (the thread changed since the preview, or while writing; nothing was written);
     *       409 CONFIRMATION_REQUIRED (the plan has `check` or `new_secrets` entries and `confirmed` is
     *       not true).
     *     operationId: updateThreadModel
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *       - in: path
     *         name: thread_model_id
     *         required: true
     *         schema: { type: string }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [to, plan_hash]
     *             properties:
     *               to: { type: string, description: The configuration id the preview named. }
     *               plan_hash: { type: string, description: The `plan_hash` the preview returned. }
     *               confirmed: { type: boolean, description: The user ticked the items marked for checking and the new credentials. }
     *     responses:
     *       200:
     *         description: The thread model, moved.
     *         content:
     *           application/json:
     *             schema: { type: object, additionalProperties: true }
     *       401:
     *         description: Authorization required.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       403:
     *         description: The caller may not change the thread, or UPDATE_TARGET_FORBIDDEN.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       404:
     *         description: The thread has no such model (THREAD_MODEL_NOT_FOUND).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       409:
     *         description: UPDATE_TARGET_CHANGED, THREAD_RUN_ACTIVE, PLAN_CHANGED or CONFIRMATION_REQUIRED.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.post("/:id/models/:threadModelId/update", async (req, res) => {
        try {
            const result = await service.updateThreadModel!(
                req.params.id,
                req.params.threadModelId,
                req.body,
                req.headers.authorization
            );
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    return router;
}
