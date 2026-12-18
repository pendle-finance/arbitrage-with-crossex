import { randomBytes } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import type { BorosAgentConfig } from '../borosAgent';

const DOMAIN = { name: 'Boros Alerts', version: '1', chainId: 42161 } as const;

const TYPES = {
  CrossexAlertsLink: [
    { name: 'root', type: 'address' },
    { name: 'agent', type: 'address' },
    { name: 'keyHash', type: 'bytes32' },
    { name: 'issuedAt', type: 'uint64' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

type Hex = `0x${string}`;

export type LinkAgent = Pick<BorosAgentConfig, 'root' | 'agentPrivateKey'>;

export interface AgentLinkMessage {
  root: Hex;
  agent: Hex;
  keyHash: Hex;
  /** Unix seconds. */
  issuedAt: number;
  nonce: Hex;
}

export interface SignedAgentLink {
  message: AgentLinkMessage;
  signature: Hex;
}

export async function signAgentLink(privateKey: Hex, message: AgentLinkMessage): Promise<Hex> {
  return privateKeyToAccount(privateKey).signTypedData({
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'CrossexAlertsLink',
    message: { ...message, issuedAt: BigInt(message.issuedAt) },
  });
}

/** The bot takes each nonce once and refuses an old issuedAt, so every send signs again. */
export async function newAgentLink(agent: LinkAgent, keyHash: string, nowMs: number): Promise<SignedAgentLink> {
  const message: AgentLinkMessage = {
    // viem refuses a mixed-case address whose checksum is wrong.
    root: agent.root.toLowerCase() as Hex,
    agent: privateKeyToAccount(agent.agentPrivateKey).address,
    keyHash: `0x${keyHash}`,
    issuedAt: Math.floor(nowMs / 1000),
    nonce: `0x${randomBytes(32).toString('hex')}`,
  };
  return { message, signature: await signAgentLink(agent.agentPrivateKey, message) };
}
