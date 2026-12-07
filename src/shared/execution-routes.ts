// Older saved diagrams may include the direct planner-to-merge link.
export const legacyPlannerShortcut = {from: 'planner', to: 'merge', outcome: 'all_tasks_finished'} as const;

// These links describe the execution flow on the canvas. The workflow runs its stages independently.
export const executionRoutes = [
    {from: 'merge', to: 'review', outcome: 'merged'},
    {from: 'review', to: 'deliver', outcome: 'passed'},
    {from: 'review', to: 'planner', outcome: 'changes_requested'},
] as const;

export function executionLink(from: string, to: string) {
    return executionRoutes.find(link => link.from === from && link.to === to) ?? {from, to};
}
