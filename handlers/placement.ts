/**
 * Placement policy shared by server creation and transfer: a template pinned to
 * a node may only run on that node. Returns the refusal message, or null.
 */
export function getTemplatePlacementError(
  template: { nodeId?: string | number | null } | null | undefined,
  targetNodeId: string | number,
): string | null {
  if (template?.nodeId && String(template.nodeId) !== String(targetNodeId)) {
    return "This software is not available on the selected node";
  }
  return null;
}
