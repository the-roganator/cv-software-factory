/**
 * Helm, as the scan renders a chart (scan.ts's `helmTemplateArgs`): the real Helm runs, with the chart's repository
 * (`--repo`) in the gateway's path form, so it reads the repository's index and the chart's tarball from the world
 * and can reach no other host. The world's index names each tarball in the same form (`World.viaGateway`). Every
 * other call (`helm version`) runs the real Helm as it was given.
 */
import { ENV, GATEWAY_PREFIX } from '../../ports.ts';
import { encode, failed, type ToolAnswer, type ToolCall } from './protocol.ts';

/** A URL in the gateway's path form: `<gateway>/_sim/<token>/<host><path>`. */
export function gatewayForm(url: string, gateway: string, token: string) {
  const parsed = new URL(url);
  return `${gateway.replace(/\/$/, '')}${GATEWAY_PREFIX}/${token}/${parsed.host}${parsed.pathname}${parsed.search}`;
}

export function helm(call: ToolCall): ToolAnswer {
  const real = call.real?.helm;
  if (!real) return encode(failed(127, 'helm: the simulation found no real helm on PATH past its shims'));
  if (!call.args.some((arg) => arg === '--repo' || arg.startsWith('--repo=')))
    return { exec: { file: real, args: call.args } };
  const gateway = call.env[ENV.gateway];
  const token = call.env[ENV.token];
  if (!gateway || !token)
    return encode(failed(1, 'Error: the simulation gave this call no gateway, so Helm could reach no repository'));
  const args: string[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const arg = call.args[i] ?? '';
    if (arg === '--repo') {
      const repo = call.args[++i];
      if (repo === undefined) return encode(failed(1, 'Error: flag needs an argument: --repo'));
      args.push('--repo', gatewayForm(repo, gateway, token));
    } else if (arg.startsWith('--repo='))
      args.push(`--repo=${gatewayForm(arg.slice('--repo='.length), gateway, token)}`);
    else args.push(arg);
  }
  return { exec: { file: real, args } };
}
