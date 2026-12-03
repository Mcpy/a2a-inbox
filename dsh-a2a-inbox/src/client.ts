/**
 * A2A (Agent2Agent) Protocol v1.0 — outbound client.
 *
 * A thin client that discovers an agent via its AgentCard and speaks the
 * JSONRPC binding: SendMessage (sync/async), SendStreamingMessage,
 * GetTask, CancelTask, ListTasks.
 */

import { fetchAgentCard, pickInterface } from './card.js';
import type { AgentCard, Message, SendMessageConfiguration, SendMessageResponse, StreamResponse, Task } from './protocol.js';
import { TaskState, isTerminal } from './protocol.js';
import { JsonRpcClient, type JsonRpcClientOptions, type JsonRpcCallOptions } from './jsonrpc.js';
import { A2AError } from './errors.js';

export interface A2AClientOptions extends JsonRpcClientOptions {
  /** Prefer a specific protocol binding. Default 'JSONRPC'. */
  preferredBinding?: string;
}

/** A2A client bound to one remote agent. */
export class A2AClient {
  readonly card: AgentCard;
  private readonly rpc: JsonRpcClient;
  readonly endpointUrl: string;
  readonly tenant?: string;

  static async connect(
    agentCardUrlOrBase: string,
    options: A2AClientOptions = {},
  ): Promise<A2AClient> {
    const card = await fetchAgentCard(agentCardUrlOrBase, options);
    return new A2AClient(card, options);
  }

  constructor(card: AgentCard, options: A2AClientOptions = {}) {
    this.card = card;
    const { iface, url } = pickInterface(card, options.preferredBinding);
    this.endpointUrl = url;
    this.tenant = iface.tenant;
    this.rpc = new JsonRpcClient(url, options);
  }

  /** Send a message; returns a Task or Message per the server's choice. */
  async sendMessage(
    message: Message,
    configuration?: SendMessageConfiguration,
    options: JsonRpcCallOptions = {},
  ): Promise<SendMessageResponse> {
    return this.rpc.call<SendMessageResponse>('SendMessage', {
      message,
      configuration,
      ...(this.tenant ? { tenant: this.tenant } : {}),
    }, options);
  }

  /** Send a message over a stream, yielding all StreamResponse events. */
  streamMessage(
    message: Message,
    configuration: SendMessageConfiguration = {},
    options: JsonRpcCallOptions = {},
  ): AsyncGenerator<StreamResponse> {
    return this.rpc.stream<StreamResponse>('SendStreamingMessage', {
      message,
      configuration,
      ...(this.tenant ? { tenant: this.tenant } : {}),
    }, options);
  }

  async getTask(id: string, historyLength?: number, options: JsonRpcCallOptions = {}): Promise<Task> {
    return this.rpc.call<Task>('GetTask', {
      id,
      ...(historyLength !== undefined ? { historyLength } : {}),
      ...(this.tenant ? { tenant: this.tenant } : {}),
    }, options);
  }

  async listTasks(params: {
    contextId?: string;
    status?: TaskState;
    pageSize?: number;
    pageToken?: string;
    includeArtifacts?: boolean;
  } = {}, options: JsonRpcCallOptions = {}): Promise<{
    tasks: Task[];
    nextPageToken: string;
    pageSize: number;
    totalSize: number;
  }> {
    return this.rpc.call('ListTasks', { ...params, ...(this.tenant ? { tenant: this.tenant } : {}) }, options);
  }

  async cancelTask(id: string, options: JsonRpcCallOptions = {}): Promise<Task> {
    return this.rpc.call<Task>('CancelTask', {
      id,
      ...(this.tenant ? { tenant: this.tenant } : {}),
    }, options);
  }

}
