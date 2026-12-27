// Claude Desktop 在查看端保存的远端日志副本（含子代理）。真实项目键由绝对路径编码，
// 不会是裸 ssh-UUID。只识别 projects 直属目录，不按用户名、cwd 或普通项目名猜设备。
export function isClaudeSshMirror(file) {
  if (typeof file !== 'string') return false
  const project = file.replaceAll('\\', '/').match(/(?:^|\/)\.claude\/projects\/([^/]+)\//i)?.[1]
  return /^ssh-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(project)
}
