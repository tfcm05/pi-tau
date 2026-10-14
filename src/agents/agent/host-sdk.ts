/**
 * 宿主 Pi SDK 注入点：子会话必须用宿主的 createAgentSession /
 * SessionManager / SettingsManager / DefaultResourceLoader，否则
 * ModelRuntime 协议可能对不上（扩展图与宿主加载到不同的 SDK 副本）。
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export type AgentSessionFactory = typeof createAgentSession;
export type HostSessionDependencies = {
  SessionManager: typeof SessionManager;
  SettingsManager: typeof SettingsManager;
  DefaultResourceLoader: typeof DefaultResourceLoader;
};

const localSessionDependencies: HostSessionDependencies = {
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
};

let agentSessionFactory: AgentSessionFactory = createAgentSession;
let sessionDependencies: HostSessionDependencies = localSessionDependencies;

/** 用宿主 Pi SDK 创建子会话，使其 ModelRuntime 协议与宿主一致。 */
export function installHostCreateAgentSession(
  factory: AgentSessionFactory,
  dependencies: HostSessionDependencies = localSessionDependencies,
): void {
  agentSessionFactory = factory;
  sessionDependencies = dependencies;
}

export function getAgentSessionFactory(): AgentSessionFactory {
  return agentSessionFactory;
}

export function getSessionDependencies(): HostSessionDependencies {
  return sessionDependencies;
}
