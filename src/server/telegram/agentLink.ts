import { randomBytes } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import type { BorosAgentConfig } from '../borosAgent';

const DOMAIN = { name: 'Boros Alerts', version: '1', chainId: 42161 } as const;

const TYPES = {
  CrossexAlertsLink: [
    { name: 'root', type: 'address' },
    { name: 'accountId', type: 'uint8' },
    { name: 'agent', type: 'address' },
    { name: 'keyHash', type: 'bytes32' },
    { name: 'botHost', type: 'string' },
    { name: 'issuedAt', type: 'uint64' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

type Hex = `0x${string}`;

export interface AgentLinkMessage {
  root: Hex;
  accountId: 0;
  agent: Hex;
  keyHash: Hex;
  botHost: string;
  /** Unix seconds. */
  issuedAt: number;
  nonce: Hex;
}

export interface SignedAgentLink {
  message: AgentLinkMessage;
  signature: Hex;
}

/** The bot refuses any hex that is not lowercase, so every hex field here is. */
const lower = (hex: string): Hex => hex.toLowerCase() as Hex;

export async function signAgentLink(privateKey: Hex, message: AgentLinkMessage): Promise<Hex> {
  return privateKeyToAccount(privateKey).signTypedData({
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'CrossexAlertsLink',
    message: { ...message, issuedAt: BigInt(message.issuedAt) },
  });
}

/** A fresh request: the bot takes each nonce once and refuses an old issuedAt,
 * so every send signs again. `keyHash` is the key file's 64 hex chars. */
export async function newAgentLink(
  agent: BorosAgentConfig,
  input: { keyHash: string; botHost: string; nowMs: number },
): Promise<SignedAgentLink> {
  const message: AgentLinkMessage = {
    root: lower(agent.root),
    accountId: 0,
    agent: lower(privateKeyToAccount(agent.agentPrivateKey).address),
    keyHash: lower(`0x${input.keyHash}`),
    botHost: input.botHost,
    issuedAt: Math.floor(input.nowMs / 1000),
    nonce: lower(`0x${randomBytes(32).toString('hex')}`),
  };
  return { message, signature: await signAgentLink(agent.agentPrivateKey, message) };
}
