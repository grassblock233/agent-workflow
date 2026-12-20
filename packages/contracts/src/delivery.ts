export type WorkspaceGit = {
  root: string;
  version: number;
  status: 'missing' | 'unborn' | 'ready';
  branch: string | null;
  head: string | null;
  changes: string[];
  staged: string[];
  action?: { kind: 'init' | 'initial-commit'; command: string[]; confirmation: string };
};

export type DeliveryFile = {
  path: string;
  kind: 'file' | 'symlink' | 'submodule';
  oid: string;
  size: number | null;
  executable: boolean;
};

export type ReviewedDelivery = {
  deliveryId: string;
  runId: string;
  frameId: string;
  ownerNodeId: string;
  generation: number;
  round: number;
  branch: string;
  sha: string;
  review: {
    candidate: string;
    passed: boolean;
    text: string;
    evidence: { ref: string; tool: string; success: boolean; code?: number }[];
  };
};
export type DeliveryRepository = {
  deliveryId?: string;
  version: number;
  root: string;
  base: string;
  sha: string;
  deliveryBranch: string;
  deliveryHead: string | null;
  currentBranch: string | null;
  currentHead: string | null;
  merged: boolean;
  applyError?: string;
  changes: { status: string; path: string }[];
};
