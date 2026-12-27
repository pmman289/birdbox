import type { FastifyPluginAsync } from "fastify";

import type { MutationService } from "../application-contracts.js";
import { fail } from "../errors.js";
import { jsonBody, readSignal, validId } from "./admin-json.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";
import { registerReviewedResources, respond } from "./reviewed-resources.js";
import { upgradeRoutes, type UpgradeRouteOptions } from "./upgrade-routes.js";

interface MutationRoutesOptions extends SessionOptions, UpgradeRouteOptions {
  service: MutationService;
}

type NodeTarget = { Params: { nodeId: string } };
type PeerTarget = { Params: { peerId: string } };
type Domain = { Params: { domainId: string } };
// Only authenticated editors can submit complete domain and channel graphs.
const domainLimits = { bodyLimit: 8 * 1024 * 1024 };
const sessionLimits = { bodyLimit: 1024 * 1024 };
type Review = { Querystring: { previewId?: string } };

export const mutationRoutes: FastifyPluginAsync<MutationRoutesOptions> = async (app, options) => {
  const { service } = options;
  // A fresh installation cannot supply an admin cookie. Only this one route
  // uses a short-lived delivery capability instead of the authenticated scope.
  const deliveryPath = "/api/nodes/setup-script/:deliveryToken";
  // Never consume a limited download or reveal a ticket's existence on HEAD.
  app.head(deliveryPath, (_request, reply) => reply.code(405).header("allow", "GET").send());
  app.get<{ Params: { deliveryToken: string } }>(deliveryPath, {
    exposeHeadRoute: false,
  }, async (request, reply) => {
    const token = request.params.deliveryToken;
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) fail(404, "准备脚本不存在或已过期");
    const script = await service.getNodeSetupScript(token);
    return reply
      .code(200)
      .headers({
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store, max-age=0",
        "content-disposition": "inline; filename=birdbox-node-setup.sh",
        "x-content-type-options": "nosniff",
      })
      .send(script);
  });

  await app.register(async admin => {
    admin.addHook("onRequest", async (request, reply) => {
      if (!(await requireAuthentication(request, reply, options))) return reply;
    });
    registerReviewedResources(admin, service);
    await admin.register(upgradeRoutes, options);

    admin.get<NodeTarget & { Querystring: { revision?: string } }>("/api/nodes/:nodeId/bird/config", (req, reply) =>
      respond(reply, service.getBirdConfig(validId(req.params.nodeId), req.query.revision)));
    admin.post<NodeTarget>("/api/nodes/:nodeId/bird/config/preview", sessionLimits, (req, reply) =>
      respond(reply, service.previewBirdConfig(validId(req.params.nodeId), jsonBody(req), readSignal(reply))));
    admin.post<NodeTarget>("/api/nodes/:nodeId/bird/config", sessionLimits, (req, reply) =>
      respond(reply, service.applyBirdConfig(validId(req.params.nodeId), jsonBody(req))));
    admin.get("/api/bird/history", (_req, reply) => respond(reply, service.getBirdHistory()));
    admin.post("/api/bird/history/label", (req, reply) =>
      respond(reply, service.labelBirdHistory(jsonBody(req))));
    admin.post("/api/bird/history/restore/preview", (req, reply) =>
      respond(reply, service.previewBirdConfig(null, jsonBody(req), readSignal(reply))));
    admin.post("/api/bird/history/restore", (req, reply) =>
      respond(reply, service.applyBirdConfig(null, jsonBody(req))));

    admin.post("/api/nodes/setup-script", (req, reply) => respond(reply, service.createNodeSetupScript(jsonBody(req))));
    admin.post<NodeTarget>("/api/nodes/:nodeId/reinstall-script", (req, reply) =>
      respond(reply, service.createNodeReinstallScript(validId(req.params.nodeId), jsonBody(req))),
    );
    admin.post<NodeTarget>("/api/nodes/:nodeId/agent-upgrade-script", (req, reply) =>
      respond(reply, service.createNodeAgentUpgradeScript(validId(req.params.nodeId), jsonBody(req))),
    );
    admin.post<NodeTarget>("/api/nodes/:nodeId/promote-agent", (req, reply) =>
      respond(reply, service.promoteNodeToAgent(validId(req.params.nodeId), jsonBody(req))),
    );
    admin.post("/api/nodes/test", (req, reply) => respond(reply, service.testNode(jsonBody(req), readSignal(reply))));
    admin.post("/api/nodes", (req, reply) => respond(reply, service.createNode(jsonBody(req))));
    admin.put<NodeTarget>("/api/nodes/:nodeId", (req, reply) =>
      respond(reply, service.updateNode(validId(req.params.nodeId), jsonBody(req))),
    );
    admin.delete<NodeTarget & { Querystring: { force?: string } }>("/api/nodes/:nodeId", (req, reply) => {
      const force = req.query.force ?? "false";
      if (force !== "true" && force !== "false") fail(400, "force 必须为 true 或 false");
      return respond(reply, service.deleteNode(validId(req.params.nodeId), force === "true", jsonBody(req), req.id));
    });
    admin.post<NodeTarget>("/api/nodes/:nodeId/peers", (req, reply) =>
      respond(reply, service.createPeer(validId(req.params.nodeId), jsonBody(req))),
    );
    admin.put<PeerTarget>("/api/peers/:peerId", (req, reply) =>
      respond(reply, service.updatePeer(validId(req.params.peerId), jsonBody(req))),
    );
    admin.delete<PeerTarget>("/api/peers/:peerId", (req, reply) =>
      respond(reply, service.deletePeer(validId(req.params.peerId), jsonBody(req))),
    );

    admin.get<Review & { Querystring: { nodeId?: string; peerId?: string } }>(
      "/api/sessions/editor-context",
      (req, reply) =>
        respond(
          reply,
          service.getSessionContext(validId(req.query.nodeId), validId(req.query.peerId), req.query.previewId),
        ),
    );
    admin.post("/api/sessions/preview", sessionLimits, (req, reply) =>
      respond(reply, service.previewSession(jsonBody(req), readSignal(reply))),
    );
    admin.post("/api/sessions/apply", sessionLimits, (req, reply) => respond(reply, service.applySession(jsonBody(req))));
    admin.delete<{ Params: { sessionId: string } }>("/api/sessions/:sessionId", (req, reply) =>
      respond(reply, service.deleteSession(validId(req.params.sessionId), jsonBody(req))),
    );

    for (const kind of ["ibgp-domains", "ospf"] as const) {
      const path = "/api/" + kind;
      const ibgp = kind === "ibgp-domains";
      admin.get<Review>(path, (req, reply) =>
        respond(reply, ibgp ? service.listIbgpDomains(req.query.previewId) : service.listOspfDomains(req.query.previewId)),
      );
      admin.post(path + "/preview", domainLimits, (req, reply) =>
        respond(
          reply,
          ibgp
            ? service.previewIbgpDomain(jsonBody(req), readSignal(reply))
            : service.previewOspfDomain(jsonBody(req), readSignal(reply)),
        ),
      );
      admin.post(path, domainLimits, (req, reply) =>
        respond(reply, ibgp ? service.createIbgpDomain(jsonBody(req)) : service.createOspfDomain(jsonBody(req))),
      );
      admin.put<Domain>(path + "/:domainId", domainLimits, (req, reply) =>
        respond(
          reply,
          ibgp
            ? service.updateIbgpDomain(validId(req.params.domainId), jsonBody(req))
            : service.updateOspfDomain(validId(req.params.domainId), jsonBody(req)),
        ),
      );
      admin.delete<Domain>(path + "/:domainId", (req, reply) =>
        respond(
          reply,
          ibgp
            ? service.deleteIbgpDomain(validId(req.params.domainId), jsonBody(req))
            : service.deleteOspfDomain(validId(req.params.domainId), jsonBody(req)),
        ),
      );
      admin.patch<Domain>(path + "/:domainId/layout", domainLimits, (req, reply) =>
        respond(
          reply,
          ibgp
            ? service.updateIbgpDomainLayout(validId(req.params.domainId), jsonBody(req))
            : service.updateOspfDomainLayout(validId(req.params.domainId), jsonBody(req)),
        ),
      );
    }
    admin.patch("/api/ospf/layout", domainLimits, (req, reply) => respond(reply, service.updateOspfLayout(jsonBody(req))));
    admin.post("/api/ospf/render", domainLimits, (req, reply) => respond(reply, service.renderOspfDomain(jsonBody(req))));
  });
};
