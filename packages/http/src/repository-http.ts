import type { Router } from 'express';
import type { Service } from '@weave/core';

export function repositoryRoutes(api: Router, service: Service) {
  api.get('/workspaces/:id/git/changes', async (req, res) =>
    res.json(service.filter.clean(await service.workspaceChanges(req.params.id))),
  );
}
