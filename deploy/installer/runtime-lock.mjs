// Node's release notes and the Caddy release assets supply these archive pins.
export const installerNode = Object.freeze({ version: 'v26.13.0', modules: '147' });
export const installerCaddy = '2.11.9';

export function runtimeArchives(arch) {
  if (arch !== 'arm64' && arch !== 'x64') throw new Error('INSTALLER_ARCHITECTURE');
  const nodeRoot = 'node-' + installerNode.version + '-darwin-' + arch;
  const node = nodeRoot + '.tar.xz';
  const caddy = 'caddy_' + installerCaddy + '_mac_' + (arch === 'arm64' ? 'arm64' : 'amd64') + '.tar.gz';
  return {
    node: {
      name: node, url: 'https://nodejs.org/dist/' + installerNode.version + '/' + node,
      sha256: arch === 'arm64'
        ? '6f5b3187d9df9fc007e881167905bc7d69ad26450ddc377c83d63256a2495b6e'
        : '8bd636bc981a92e1ab930c02340eece2076eb1aaf94d14e421cdeeddc1292298',
      binary: nodeRoot + '/bin/node', license: nodeRoot + '/LICENSE',
    },
    caddy: {
      name: caddy, url: 'https://github.com/caddyserver/caddy/releases/download/v' + installerCaddy + '/' + caddy,
      sha256: arch === 'arm64'
        ? 'd075afc620376679a77b453399bf7ada264cab3280b2833e4ed1372abc0c1c13'
        : '22af256a2cc45606f6bfa8786cd89130529331319665926f4e972234a658fb30',
      binary: 'caddy', license: 'LICENSE',
    },
  };
}
