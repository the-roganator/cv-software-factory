/**
 * The gateway's settings, read from the environment (docs/ON-THE-HOST.md#the-workers-and-the-gateway). `GatewayConfig`
 * names the variable behind each, and `configFromEnv` holds the defaults. `DATABASE_URL`, or the `PG*` variables, name
 * the store (`service.ts`).
 */
import { MODELS } from '../../../../policy/models.ts';
import { PROFILES, type Profile } from '../../../../policy/spend.ts';
import { MODES, type Mode } from './gateway.ts';

export interface GatewayConfig {
  /** `GATEWAY_MODE`: one of `MODES`. */
  mode: Mode;
  /** `TYPESAFE_API_KEY`: TypeSafe's key, for judgements. Without it they are replayed, whatever the mode. */
  apiKey: string | undefined;
  /** `TYPESAFE_URL`: the address of a stand-in for TypeSafe; unset, TypeSafe's own. */
  typesafeUrl: string | undefined;
  /** `CASSETTES_DIR`: the folder cassettes are recorded in, which is also read. */
  cassettesDir: string | undefined;
  /** `CASSETTES_READ`: more folders to read, separated by colons, such as the committed evaluation cassettes. */
  cassettesRead: string[];
  /** `FACTORY_PROFILE`: which bounds in `policy/` Martin's settings are held to, and which defaults they have. */
  profile: Profile;
  /** `PORT`. */
  port: number;
  /**
   * `ANTHROPIC_API_KEY`: Anthropic's key, for agents. Without it, their calls to Claude are replayed where the mode
   * replays, and refused where it does not.
   */
  anthropicKey: string | undefined;
  /** `ANTHROPIC_URL`: the address of a stand-in for Anthropic; unset, Anthropic's own. */
  anthropicUrl: string | undefined;
  /** `LOCAL_MODELS_URL`: LM Studio's address, for a profile with a local model. */
  localModelsUrl: string;
  /** `ALL_LOCAL`, `true` for every agent to go to the profile's local model whatever the settings say. */
  allLocal: boolean;
  /** `JUDGEMENTS_TOKEN`: triage's caller token, which every judgement must carry. Without it, every one is 401. */
  judgementsToken: string | undefined;
}

/** `make judgements-token` makes 64 hex characters; anything much shorter could be guessed. */
const SHORTEST_TOKEN = 32;

/**
 * Triage's caller token for judgements, as the gateway and triage both read it from `JUDGEMENTS_TOKEN`: undefined when
 * unset, and refused when it is short enough to guess or holds whitespace, which a header would not carry as written.
 */
export function judgementsToken(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/\s/.test(value)) throw new Error('JUDGEMENTS_TOKEN holds whitespace: make one with openssl rand -hex 32.');
  if (value.length < SHORTEST_TOKEN) {
    throw new Error(`JUDGEMENTS_TOKEN is under ${SHORTEST_TOKEN} characters: make one with openssl rand -hex 32.`);
  }
  return value;
}

const oneOf = <T extends string>(name: string, value: string, allowed: readonly T[]): T => {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} is ${JSON.stringify(value)}; it must be one of ${allowed.join(', ')}.`);
  }
  return value as T;
};

export function configFromEnv(env: NodeJS.ProcessEnv): GatewayConfig {
  const apiKey = env.TYPESAFE_API_KEY || undefined;
  const config: GatewayConfig = {
    mode: oneOf('GATEWAY_MODE', env.GATEWAY_MODE || 'replay', MODES),
    apiKey,
    typesafeUrl: env.TYPESAFE_URL || undefined,
    cassettesDir: env.CASSETTES_DIR || undefined,
    cassettesRead: (env.CASSETTES_READ ?? '').split(':').filter(Boolean),
    profile: oneOf('FACTORY_PROFILE', env.FACTORY_PROFILE || 'local', PROFILES),
    port: Number(env.PORT ?? 8080),
    anthropicKey: env.ANTHROPIC_API_KEY || undefined,
    anthropicUrl: env.ANTHROPIC_URL || undefined,
    localModelsUrl: env.LOCAL_MODELS_URL || 'http://127.0.0.1:1234',
    allLocal: env.ALL_LOCAL === 'true',
    judgementsToken: judgementsToken(env.JUDGEMENTS_TOKEN),
  };
  if (config.allLocal && !MODELS[config.profile].local) {
    throw new Error(`ALL_LOCAL sends every agent to the local model, and the ${config.profile} profile has none.`);
  }
  // Recording needs somewhere to record, whenever there is a provider to record from: TypeSafe, Anthropic, or the
  // profile's local model, which needs no key.
  const records = config.mode === 'record' || config.mode === 'replay-record';
  const provider = apiKey || config.anthropicKey || MODELS[config.profile].local;
  if (records && provider && !config.cassettesDir) {
    throw new Error(`GATEWAY_MODE ${config.mode} records cassettes, so set CASSETTES_DIR to the folder for them.`);
  }
  return config;
}
