// DSH 0.4 起工作区不再有 path：目录挂在它的默认环境上。旧版照旧读 path。

/** 工作区的主目录；读不到就返回空串。 */
export function workspacePath(registry, workspace) {
  if (!workspace) return ''
  if (typeof workspace.path === 'string') return workspace.path
  try {
    return String(registry?.environments?.mainDirectory?.(workspace.defaultEnvironmentId) || '')
  } catch (error) { return '' }
}
