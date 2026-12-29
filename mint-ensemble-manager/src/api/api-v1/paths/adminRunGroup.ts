import { Router, Response } from "express";
import { UnifiedExecutionError } from "@/classes/common/errors";
import type { RunGroupService } from "@/api/api-v1/services/runGroupService";

function sendError(res: Response, error: unknown) {
    if (error instanceof UnifiedExecutionError) {
        return res.status(error.statusCode).json({
            message: error.message,
            code: error.code,
            ...(error.details === undefined ? {} : { details: error.details })
        });
    }
    // Never echo the request or a Tapis answer.
    console.error("Run group route failed:", error instanceof Error ? error.message : "error");
    return res.status(503).json({
        message: "Run access is not available right now. Try again later.",
        code: "RUN_GROUP_UNAVAILABLE"
    });
}

/**
 * @openapi
 * /admin/run-group:
 *   get:
 *     summary: The run group and the caller's role in it.
 *     description: >
 *       The Tapis Workflows group the SVO adapter submits runs under (its name comes
 *       from the adapter), read with the caller's own token. `role` is owner, admin,
 *       member or none (Tapis refused the read, so the caller is not a member). The
 *       member list is returned only to owners and admins.
 *     operationId: getRunGroup
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     responses:
 *       200:
 *         description: The group and the caller's role.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *               properties:
 *                 group:
 *                   type: string
 *                 role:
 *                   type: string
 *                   enum: [owner, admin, member, none]
 *                 verifies_usernames:
 *                   type: boolean
 *                 members:
 *                   type: array
 *                   items:
 *                     type: object
 *                     additionalProperties: true
 *                     properties:
 *                       username:
 *                         type: string
 *                       is_admin:
 *                         type: boolean
 *                       owner:
 *                         type: boolean
 *       default:
 *         description: >
 *           The read failed (RUN_GROUP_ACTOR_UNVERIFIED 401, RUN_GROUP_UNAVAILABLE 503).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 * /admin/run-group/members:
 *   post:
 *     summary: Add a member to the run group.
 *     description: >
 *       Admins only. Adds the user as a plain member. Refused when they are already in
 *       the group. Codes: RUN_GROUP_INVALID_USERNAME 400, RUN_GROUP_ACTOR_UNVERIFIED 401,
 *       RUN_GROUP_ADMIN_REQUIRED 403, RUN_GROUP_UNKNOWN_USER 404 (no Tapis account), RUN_GROUP_ALREADY_MEMBER
 *       409, RUN_GROUP_RATE_LIMITED 429, RUN_GROUP_UNAVAILABLE 503.
 *     operationId: addRunGroupMember
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *             properties:
 *               username:
 *                 type: string
 *     responses:
 *       201:
 *         description: The member was added.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *               properties:
 *                 group:
 *                   type: string
 *                 username:
 *                   type: string
 *                 is_admin:
 *                   type: boolean
 *       default:
 *         description: The change was refused or failed.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 * /admin/run-group/members/{username}:
 *   delete:
 *     summary: Remove a member from the run group.
 *     description: >
 *       Admins only. Refuses an admin, the owner, the caller themselves, and someone who
 *       is not a member (RUN_GROUP_ADMIN_TARGET, RUN_GROUP_OWNER_TARGET,
 *       RUN_GROUP_SELF_REMOVAL 409; RUN_GROUP_NOT_A_MEMBER 404).
 *     operationId: removeRunGroupMember
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: username
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: The member was removed.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *               properties:
 *                 group:
 *                   type: string
 *                 username:
 *                   type: string
 *                 removed:
 *                   type: boolean
 *       default:
 *         description: The change was refused or failed.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 * /admin/run-group/admins:
 *   post:
 *     summary: Make a user a run admin.
 *     description: >
 *       Admins only. Adds a non-member as an admin. For an existing member the service
 *       tries Tapis's update call, then removes and re-adds them as an admin, and adds
 *       them back as a member if that fails (RUN_GROUP_PROMOTE_FAILED 502, still a
 *       member; RUN_GROUP_MEMBER_LOST 502, no longer in the group). Never demotes.
 *       An admin or the owner is refused (RUN_GROUP_ADMIN_TARGET, RUN_GROUP_OWNER_TARGET 409).
 *       The target must be a CKAN sysadmin, read with the caller's own token
 *       (RUN_GROUP_NOT_SYSADMIN 403).
 *     operationId: makeRunGroupAdmin
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *             properties:
 *               username:
 *                 type: string
 *     responses:
 *       200:
 *         description: The user is now a run admin.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *               properties:
 *                 group:
 *                   type: string
 *                 username:
 *                   type: string
 *                 is_admin:
 *                   type: boolean
 *       default:
 *         description: The change was refused or failed.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 */
export default function (service: RunGroupService) {
    const router = Router();

    // Membership answers are per caller and must never be cached.
    router.use((_req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        next();
    });

    router.get("/", async (req, res) => {
        try {
            return res.status(200).json(await service.get(req.headers.authorization));
        } catch (error) {
            return sendError(res, error);
        }
    });

    router.post("/members", async (req, res) => {
        try {
            const result = await service.addMember(req.headers.authorization, req.body?.username);
            return res.status(201).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    router.delete("/members/:username", async (req, res) => {
        try {
            const result = await service.removeMember(
                req.headers.authorization,
                req.params.username
            );
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    router.post("/admins", async (req, res) => {
        try {
            const result = await service.makeRunAdmin(
                req.headers.authorization,
                req.body?.username
            );
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    return router;
}
