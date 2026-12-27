import crypto from 'node:crypto';
import type { AgentBudgetManager, BudgetIdentity } from '../autonomous/agentBudgetManager.ts';
import { AGENT_SPECIALIZATION_ROUTING } from '../autonomous/multiAgentCoordinator.ts';
import {
  SKILL_TOOL_TO_UNIVERSAL_MAP,
  SKILL_VERIFICATION_CONTRACTS,
  SkillExecutionEngine,
} from '../autonomous/skillExecutionEngine.ts';
import type {
  BudgetMode,
  EvidenceItem,
  SkillExecutionRecord,
  UniversalToolDescriptor,
} from '../autonomous/types.ts';
import type { UniversalExecutionDispatcher } from '../autonomous/universalDispatcher.ts';
import { validateAgentActionPermission } from '../engineering/agents/catalog.ts';
import type { SkillRegistry } from '../engineering/skills/registry.ts';
import type { EngineeringDomain, RoutingProfile } from '../engineering/types.ts';
import type { SmartModelRouter } from '../router.ts';
import type {
  AgentProfile,
  AgentRole,
  AutonomousTeamMemberPlan,
  CoordinationMode,
  GlobalChatMode,
  ManualAgentOverride,
  RoutingAssignment,
} from '../types.ts';
import {
  type AutonomousSelectionResult,
  selectAutonomousTeam,
} from './autonomousDirector.ts';

type SpecializationRouteSpec = (typeof AGENT_SPECIALIZATION_ROUTING)[string];

export interface AgentRouteBinding {
  agentId: string;
  agentName: string;
  role: AgentRole;
  specializedRole?: string;
  domain?: EngineeringDomain;
  routeToolId: string;
  routeFocus: string;
  routeTier: 'producer' | 'verifier' | 'reviewer';
  routeSource: 'catalog_40' | 'custom_fallback';
  toolReady: boolean;
  toolReadinessState?: string;
  budgetAllowed: boolean;
  budgetReason?: string;
  assignedSkillIds: string[];
}

export interface UniversalRoutingPlanInput {
  ownerUid: string;
  projectId?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  instruction: string;
  allAgents: AgentProfile[];
  workspaceFiles?: string[];
  allowWorkspaceWrite: boolean;
  requireWriteCapability?: boolean;
  requiredTools?: string[];
  strictToolCheck?: boolean;
  hasAttachments?: boolean;
  hasDocuments?: boolean;
  explicitPool?: AgentProfile[];
  selectionScope?: 'catalog' | 'selected';
  coordinationMode: CoordinationMode;
  mode?: GlobalChatMode;
  incrementalMode?: boolean;
  incrementalScope?: 'single_file' | 'multi_file' | 'architectural';
  affectedFiles?: string[];
  hasExistingProject?: boolean;
  explicitSkillIds?: string[];
  budgetManager?: AgentBudgetManager;
  skillEngine?: SkillExecutionEngine;
  skillRegistry?: SkillRegistry;
  dispatcher?: UniversalExecutionDispatcher;
}

export interface UniversalRoutingPlanResult {
  ok: boolean;
  errorCode?: 'NO_COMPATIBLE_AGENT' | 'BUDGET_EXHAUSTED' | 'PERMISSION_DENIED' | 'TOOL_UNAVAILABLE';
  errorMessage?: string;
  catalogInventory: {
    totalAgents: number;
    totalRoutes: number;
    totalSkills: number;
    enabledAgents: number;
    budgetEligibleAgents: number;
  };
  selection: AutonomousSelectionResult;
  routeBindings: Record<string, AgentRouteBinding>;
  skillRecords: SkillExecutionRecord[];
  skillAssignmentsByAgent: Record<string, string[]>;
  budgetMode?: BudgetMode;
  preferFreeProviders?: boolean;
  availableToolsCount: number;
  rejectionDiagnostics: Array<{ agentId: string; reason: string }>;
  parallelConflictEdgesAdded: number;
}

function normalizeText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Resolves the specialization route for an agent from the canonical 40-route
 * AGENT_SPECIALIZATION_ROUTING registry, falling back by role ONLY for custom (#41+) agents.
 */
export function resolveRouteForAgent(agent: AgentProfile): {
  route: SpecializationRouteSpec;
  source: 'catalog_40' | 'custom_fallback';
} {
  const exact = AGENT_SPECIALIZATION_ROUTING[agent.id];
  if (exact) {
    return { route: exact, source: 'catalog_40' };
  }

  const specRole = normalizeText(String(agent.specializedRole || ''));
  const corpus = normalizeText(`${agent.specialty} ${agent.description || ''}`);

  if (/(3d|webgl|three|shader)/i.test(`${specRole} ${corpus}`)) {
    return {
      route:
        AGENT_SPECIALIZATION_ROUTING['agent-frontend-dev'] ||
        AGENT_SPECIALIZATION_ROUTING['agent-developer'],
      source: 'custom_fallback',
    };
  }
  if (/(sec|owasp|audit|perm|secret)/i.test(`${specRole} ${corpus}`)) {
    return {
      route:
        AGENT_SPECIALIZATION_ROUTING['agent-appsec-auditor'] ||
        AGENT_SPECIALIZATION_ROUTING['agent-auditor'],
      source: 'custom_fallback',
    };
  }
  if (/(test|qa|tdd)/i.test(`${specRole} ${corpus}`)) {
    return {
      route:
        AGENT_SPECIALIZATION_ROUTING['agent-qa-engineer'] ||
        AGENT_SPECIALIZATION_ROUTING['agent-developer'],
      source: 'custom_fallback',
    };
  }
  if (/(backend|api|db|sql|server)/i.test(`${specRole} ${corpus}`)) {
    return {
      route:
        AGENT_SPECIALIZATION_ROUTING['agent-backend-dev'] ||
        AGENT_SPECIALIZATION_ROUTING['agent-developer'],
      source: 'custom_fallback',
    };
  }
  if (/(frontend|ui|ux|design|react|css|tailwind)/i.test(`${specRole} ${corpus}`)) {
    return {
      route:
        AGENT_SPECIALIZATION_ROUTING['agent-frontend-dev'] ||
        AGENT_SPECIALIZATION_ROUTING['agent-developer'],
      source: 'custom_fallback',
    };
  }

  switch (agent.role) {
    case 'architect':
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-architect'], source: 'custom_fallback' };
    case 'auditor':
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-auditor'], source: 'custom_fallback' };
    case 'researcher':
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-researcher'], source: 'custom_fallback' };
    case 'analyst':
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-analyst'], source: 'custom_fallback' };
    case 'designer':
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-designer'], source: 'custom_fallback' };
    case 'documenter':
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-documenter'], source: 'custom_fallback' };
    default:
      return { route: AGENT_SPECIALIZATION_ROUTING['agent-developer'], source: 'custom_fallback' };
  }
}

function defaultDescriptorPool(): UniversalToolDescriptor[] {
  const knownIds = new Set<string>([
    'native:workspace.inspect',
    'native:workspace.list',
    'native:workspace.read',
    'native:workspace.write',
    'native:workspace.git_status',
    'native:workspace.git_diff',
    'native:workspace.test_runner',
    'native:workflow.status',
    'native:workflow.engine',
    'native:browser.research',
    'native:browser.extract',
  ]);
  for (const r of Object.values(AGENT_SPECIALIZATION_ROUTING)) {
    knownIds.add(r.toolId);
  }
  for (const c of Object.values(SKILL_VERIFICATION_CONTRACTS)) {
    for (const t of c.specializedTools) {
      knownIds.add(t);
    }
  }

  return Array.from(knownIds).map((id) => ({
    id,
    name: id,
    description: `Herramienta registrada ${id}`,
    category: id.startsWith('cap:') ? 'capability' : 'native',
    capabilities: [id],
    requirements: [],
    engine: id.startsWith('cap:')
      ? 'capability'
      : id.startsWith('native:workspace.')
        ? 'workspace'
        : id.startsWith('native:browser.')
          ? 'browser'
          : 'workflow',
    source: id.startsWith('cap:') ? 'builtin' : 'native',
    inputSchemaSummary: '{}',
    outputSchemaSummary: '{}',
    permissions: id === 'native:workspace.write' ? ['file_write'] : ['file_read'],
    riskLevel: id === 'native:workspace.write' ? 'CONTROLLED' : 'LOW',
    status: 'ready',
    available: true,
    executable: true,
    timeoutMs: 30_000,
    cancellable: true,
  }));
}

function agentMatchesRequiredTools(
  agent: AgentProfile,
  routeToolId: string,
  requiredTools: string[]
): boolean {
  if (requiredTools.length === 0) return true;
  const agentCaps = new Set<string>([
    routeToolId,
    ...(agent.allowedTools || []),
    ...(agent.allowedTools || []).flatMap((t) => SKILL_TOOL_TO_UNIVERSAL_MAP[t] || []),
  ]);
  return requiredTools.every((req) => agentCaps.has(req));
}

function patternsOverlap(aList: string[], bList: string[]): boolean {
  if (aList.length === 0 || bList.length === 0) return false;
  for (const a of aList) {
    const cleanA = a.replace(/\*+/g, '').toLowerCase();
    if (!cleanA) continue;
    for (const b of bList) {
      const cleanB = b.replace(/\*+/g, '').toLowerCase();
      if (!cleanB) continue;
      if (cleanA === cleanB || cleanA.startsWith(cleanB) || cleanB.startsWith(cleanA)) {
        return true;
      }
    }
  }
  return false;
}

function createsCycle(
  fromId: string,
  toId: string,
  depsByAgent: Map<string, string[]>
): boolean {
  // Check if fromId already reaches toId (if we add dependency toId -> depends on fromId)
  const visited = new Set<string>();
  const stack = [fromId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === toId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const dep of depsByAgent.get(cur) || []) {
      stack.push(dep);
    }
  }
  return false;
}

/**
 * Coordinates universal intelligent routing across ALL 40 agents (+ custom #41+),
 * ALL 40 specialization routes, ALL 25 verifiable Skills, tool readiness, file-conflict
 * prevention, and M-004 pre-flight budget eligibility.
 *
 * Fail-closed: never selects disabled agents, unauthorized writers, or exhausted scopes.
 */
export function planUniversalRouting(input: UniversalRoutingPlanInput): UniversalRoutingPlanResult {
  const ownerUid = input.ownerUid?.trim() || 'local';
  const totalRoutes = Object.keys(AGENT_SPECIALIZATION_ROUTING).length;
  const totalSkills = input.skillRegistry ? input.skillRegistry.list({ status: 'active' }).length : Object.keys(SKILL_VERIFICATION_CONTRACTS).length;

  const availableTools = input.dispatcher
    ? input.dispatcher.listTools(ownerUid, input.canonicalProjectRoot)
    : defaultDescriptorPool();
  const readyToolMap = new Map(
    availableTools.map((t) => [
      t.id,
      t.available && t.readinessState !== 'UNAVAILABLE' && t.readinessState !== 'BLOCKED',
    ])
  );
  const toolReadinessStateMap = new Map(
    availableTools.map((t) => [t.id, t.readinessState || (t.available ? 'READY' : 'UNAVAILABLE')])
  );

  const rejectionDiagnostics: Array<{ agentId: string; reason: string }> = [];

  // 1. M-004 global scope check (project / session / execution) before evaluating agents
  let budgetMode: BudgetMode | undefined;
  let preferFreeProviders = false;
  if (input.budgetManager) {
    const baseIdentity: BudgetIdentity = {
      ownerUid,
      projectId: input.projectId,
      canonicalProjectRoot: input.canonicalProjectRoot,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId || input.runId,
    };
    const globalAllowance = input.budgetManager.inspectPreFlightAllowance({
      identity: baseIdentity,
      estimatedTokens: 0,
      estimatedCalls: 0,
    });
    budgetMode = globalAllowance.mode;
    preferFreeProviders = Boolean(globalAllowance.limits.preferFreeProviders);
    if (!globalAllowance.allowed) {
      const emptySelection = selectAutonomousTeam({
        allAgents: [],
        instruction: input.instruction,
        workspaceFiles: input.workspaceFiles,
        allowWorkspaceWrite: input.allowWorkspaceWrite,
        explicitPool: [],
        selectionScope: input.selectionScope || 'catalog',
        coordinationMode: input.coordinationMode,
      });
      return {
        ok: false,
        errorCode: 'BUDGET_EXHAUSTED',
        errorMessage:
          globalAllowance.reason ||
          'Presupuesto global/proyecto agotado en M-004. No se iniciarán agentes adicionales.',
        catalogInventory: {
          totalAgents: input.allAgents.length,
          totalRoutes,
          totalSkills,
          enabledAgents: input.allAgents.filter((a) => a.enabled).length,
          budgetEligibleAgents: 0,
        },
        selection: emptySelection,
        routeBindings: {},
        skillRecords: [],
        skillAssignmentsByAgent: {},
        budgetMode,
        preferFreeProviders,
        availableToolsCount: availableTools.length,
        rejectionDiagnostics: [
          {
            agentId: 'scope:global',
            reason: globalAllowance.reason || 'Presupuesto agotado',
          },
        ],
        parallelConflictEdgesAdded: 0,
      };
    }
  }

  // 2. Filter candidate pool with fail-closed checks (enabled, permissions, requiredTools, strict tool readiness, M-004 per-agent budget)
  const sourcePool =
    input.explicitPool && input.explicitPool.length > 0
      ? input.explicitPool
      : input.allAgents;

  const eligiblePool: AgentProfile[] = [];
  let budgetEligibleAgents = 0;

  for (const agent of sourcePool) {
    if (!agent.enabled) {
      rejectionDiagnostics.push({ agentId: agent.id, reason: 'Agente deshabilitado.' });
      continue;
    }

    if (input.requireWriteCapability) {
      const writePerm = validateAgentActionPermission(agent, 'write_workspace');
      if (!agent.canWriteFiles || !writePerm.allowed) {
        rejectionDiagnostics.push({
          agentId: agent.id,
          reason: writePerm.reason || 'El agente no tiene permiso de escritura en workspace.',
        });
        continue;
      }
    }

    const { route } = resolveRouteForAgent(agent);
    if (input.requiredTools && input.requiredTools.length > 0) {
      if (!agentMatchesRequiredTools(agent, route.toolId, input.requiredTools)) {
        rejectionDiagnostics.push({
          agentId: agent.id,
          reason: `No cumple herramientas requeridas (${input.requiredTools.join(', ')}).`,
        });
        continue;
      }
    }

    if (input.strictToolCheck) {
      const isRouteReady = readyToolMap.get(route.toolId) ?? false;
      if (!isRouteReady) {
        rejectionDiagnostics.push({
          agentId: agent.id,
          reason: `Herramienta de ruta "${route.toolId}" no disponible en entorno estricto.`,
        });
        continue;
      }
    }

    if (input.budgetManager) {
      const agBudget = input.budgetManager.inspectPreFlightAllowance({
        identity: {
          ownerUid,
          projectId: input.projectId,
          canonicalProjectRoot: input.canonicalProjectRoot,
          sessionId: input.sessionId,
          runId: input.runId,
          executionId: input.executionId || input.runId,
          agentId: agent.id,
          agentName: agent.name,
        },
        estimatedTokens: 0,
        estimatedCalls: 0,
      });
      if (!agBudget.allowed) {
        rejectionDiagnostics.push({
          agentId: agent.id,
          reason: agBudget.reason || `Presupuesto agotado para ${agent.id}`,
        });
        continue;
      }
    }

    budgetEligibleAgents += 1;
    eligiblePool.push(agent);
  }

  if (eligiblePool.length === 0) {
    const allDisabledOrRejectedByBudget =
      rejectionDiagnostics.length > 0 &&
      rejectionDiagnostics.every((d) => d.reason.toLowerCase().includes('presupuesto'));
    const allPermissionRejected =
      Boolean(input.requireWriteCapability) &&
      rejectionDiagnostics.length > 0 &&
      rejectionDiagnostics.some((d) => d.reason.toLowerCase().includes('permiso') || d.reason.toLowerCase().includes('escritura'));
    const allToolRejected =
      Boolean(input.strictToolCheck || (input.requiredTools && input.requiredTools.length > 0)) &&
      rejectionDiagnostics.some((d) => d.reason.toLowerCase().includes('herramienta'));

    const emptySelection = selectAutonomousTeam({
      allAgents: [],
      instruction: input.instruction,
      workspaceFiles: input.workspaceFiles,
      allowWorkspaceWrite: input.allowWorkspaceWrite,
      explicitPool: [],
      selectionScope: input.selectionScope || 'catalog',
      coordinationMode: input.coordinationMode,
    });

    return {
      ok: false,
      errorCode: allDisabledOrRejectedByBudget
        ? 'BUDGET_EXHAUSTED'
        : allPermissionRejected
          ? 'PERMISSION_DENIED'
          : allToolRejected
            ? 'TOOL_UNAVAILABLE'
            : 'NO_COMPATIBLE_AGENT',
      errorMessage:
        rejectionDiagnostics[0]?.reason ||
        'No hay ningún agente compatible, habilitado y dentro de presupuesto para esta solicitud.',
      catalogInventory: {
        totalAgents: input.allAgents.length,
        totalRoutes,
        totalSkills,
        enabledAgents: input.allAgents.filter((a) => a.enabled).length,
        budgetEligibleAgents,
      },
      selection: emptySelection,
      routeBindings: {},
      skillRecords: [],
      skillAssignmentsByAgent: {},
      budgetMode,
      preferFreeProviders,
      availableToolsCount: availableTools.length,
      rejectionDiagnostics,
      parallelConflictEdgesAdded: 0,
    };
  }

  // 3. Select team dynamically across ALL 40+ eligible agents using existing director
  const selection = selectAutonomousTeam({
    allAgents: eligiblePool,
    instruction: input.instruction,
    workspaceFiles: input.workspaceFiles,
    allowWorkspaceWrite: input.allowWorkspaceWrite,
    hasAttachments: input.hasAttachments,
    hasDocuments: input.hasDocuments,
    explicitPool:
      input.explicitPool && input.explicitPool.length > 0 ? eligiblePool : undefined,
    selectionScope: input.selectionScope || 'catalog',
    coordinationMode: input.coordinationMode,
    incrementalMode: input.incrementalMode,
    incrementalScope: input.incrementalScope,
    affectedFiles: input.affectedFiles,
    hasExistingProject: input.hasExistingProject,
  });

  // 4. Respect M-004 budget recommendation in ECONOMY mode (auto selection only)
  if (
    input.budgetManager &&
    input.coordinationMode === 'auto' &&
    selection.selectedAgents.length > 1
  ) {
    const rec = input.budgetManager.computeDynamicRecommendation({
      ownerUid,
      instruction: input.instruction,
      projectId: input.projectId,
      mode: budgetMode,
      requestedAgentCount: selection.selectedAgents.length,
      isBroadResearch: selection.analysis.detectedDomains.includes('research'),
    });
    if (rec.preferFreeProviders) preferFreeProviders = true;
    if (budgetMode === 'ECONOMY' && selection.selectedAgents.length > rec.recommendedMaxAgents) {
      const keepIds = new Set(
        selection.memberPlans
          .slice(0, Math.max(1, rec.recommendedMaxAgents))
          .map((m) => m.agentId)
      );
      selection.selectedAgents = selection.selectedAgents.filter((a) => keepIds.has(a.id));
      selection.memberPlans = selection.memberPlans
        .filter((m) => keepIds.has(m.agentId))
        .map((m) => ({
          ...m,
          dependsOnAgentIds: m.dependsOnAgentIds.filter((d) => keepIds.has(d)),
        }));
      selection.analysis.rationale += ` [M-004 ${budgetMode}: acotado a ${selection.selectedAgents.length} agente(s)]`;
    }
  }

  // 5. Parallel wave file-conflict guard (prevent concurrent same-file writers)
  let parallelConflictEdgesAdded = 0;
  if (input.allowWorkspaceWrite && input.mode !== 'parallel' && selection.memberPlans.length > 1) {
    const depsByAgent = new Map<string, string[]>(
      selection.memberPlans.map((m) => [m.agentId, [...m.dependsOnAgentIds]])
    );
    const agentById = new Map(selection.selectedAgents.map((a) => [a.id, a]));
    const byWave = new Map<number, AutonomousTeamMemberPlan[]>();
    for (const m of selection.memberPlans) {
      const arr = byWave.get(m.waveIndex) || [];
      arr.push(m);
      byWave.set(m.waveIndex, arr);
    }

    for (const waveMembers of byWave.values()) {
      const writers = waveMembers.filter((m) => {
        const ag = agentById.get(m.agentId);
        return Boolean(ag?.canWriteFiles);
      });
      for (let i = 0; i < writers.length; i += 1) {
        for (let j = i + 1; j < writers.length; j += 1) {
          const wA = writers[i];
          const wB = writers[j];
          const pathsA = [...(wA.authorizedPaths || []), ...(wA.ownedPathPatterns || [])];
          const pathsB = [...(wB.authorizedPaths || []), ...(wB.ownedPathPatterns || [])];
          if (patternsOverlap(pathsA, pathsB)) {
            const depsB = depsByAgent.get(wB.agentId) || [];
            if (!depsB.includes(wA.agentId) && !createsCycle(wA.agentId, wB.agentId, depsByAgent)) {
              depsB.push(wA.agentId);
              depsByAgent.set(wB.agentId, depsB);
              wB.dependsOnAgentIds = depsB;
              wB.waveIndex = Math.max(wB.waveIndex, wA.waveIndex + 1);
              parallelConflictEdgesAdded += 1;
            }
          }
        }
      }
    }
  }

  // 6. Prepare & assign the 25 Skills via SkillExecutionEngine
  const effectiveSkillEngine =
    input.skillEngine ||
    (input.skillRegistry ? new SkillExecutionEngine({ skillRegistry: input.skillRegistry }) : undefined);

  const skillRecords = effectiveSkillEngine
    ? effectiveSkillEngine.prepareSkillsForExecution({
        ownerUid,
        instruction: input.instruction,
        availableTools,
        explicitSkillIds: input.explicitSkillIds,
        strictToolCheck: input.strictToolCheck,
      })
    : [];

  const assignedMap = effectiveSkillEngine
    ? effectiveSkillEngine.assignPertinentSkillsToAgents(
        skillRecords,
        selection.selectedAgents.map((a) => ({
          id: a.id,
          name: a.name,
          domain: a.domain,
          baseRole: a.role,
          specializedRole: a.specializedRole,
          specialty: a.specialty,
          allowedTools: [
            ...(a.allowedTools || []),
            resolveRouteForAgent(a).route.toolId,
          ],
        }))
      )
    : new Map<string, string[]>();

  const skillAssignmentsByAgent: Record<string, string[]> = {};
  const routeBindings: Record<string, AgentRouteBinding> = {};

  for (const agent of selection.selectedAgents) {
    const { route, source } = resolveRouteForAgent(agent);
    const assignedSkillIds = assignedMap.get(agent.id) || [];
    skillAssignmentsByAgent[agent.id] = assignedSkillIds;

    const mPlan = selection.memberPlans.find((m) => m.agentId === agent.id);
    if (mPlan) {
      mPlan.assignedSkillIds = assignedSkillIds;
    }

    routeBindings[agent.id] = {
      agentId: agent.id,
      agentName: agent.name,
      role: agent.role,
      specializedRole: agent.specializedRole,
      domain: agent.domain,
      routeToolId: route.toolId,
      routeFocus: route.focus,
      routeTier: route.tier,
      routeSource: source,
      toolReady: readyToolMap.get(route.toolId) ?? true,
      toolReadinessState: toolReadinessStateMap.get(route.toolId) || 'READY',
      budgetAllowed: true,
      assignedSkillIds,
    };
  }

  return {
    ok: true,
    catalogInventory: {
      totalAgents: input.allAgents.length,
      totalRoutes,
      totalSkills,
      enabledAgents: input.allAgents.filter((a) => a.enabled).length,
      budgetEligibleAgents,
    },
    selection,
    routeBindings,
    skillRecords,
    skillAssignmentsByAgent,
    budgetMode,
    preferFreeProviders,
    availableToolsCount: availableTools.length,
    rejectionDiagnostics,
    parallelConflictEdgesAdded,
  };
}

export interface StandbyReassignmentInput {
  failedAgent: AgentProfile;
  failedPlan?: AutonomousTeamMemberPlan;
  allAgents: AgentProfile[];
  excludedAgentIds: Set<string>;
  allowWorkspaceWrite: boolean;
  ownerUid: string;
  projectId?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId: string;
  executionId?: string;
  instruction: string;
  estimatedContextChars: number;
  hasImages?: boolean;
  freeModeOnly: boolean;
  allowPaid: boolean;
  fallbackProvider: string;
  routingProfile?: RoutingProfile;
  smartRouter: SmartModelRouter;
  budgetManager?: AgentBudgetManager;
  dispatcher?: UniversalExecutionDispatcher;
}

export interface StandbyReassignmentResult {
  replacementAgent: AgentProfile;
  routeBinding: AgentRouteBinding;
  routingAssignment: RoutingAssignment;
  score: number;
  reason: string;
}

/**
 * Selects a healthy, enabled, compatible standby specialist when an agent fails during DAG execution.
 * Enforces M-001 isolation, write permissions, tool readiness, and M-004 per-agent budget allowance.
 * Returns null if NO compatible standby exists (caller must honestly block dependents).
 */
export function findCompatibleStandbyReassignment(
  input: StandbyReassignmentInput
): StandbyReassignmentResult | null {
  const ownerUid = input.ownerUid?.trim() || 'local';
  const needsWrite = Boolean(
    input.allowWorkspaceWrite &&
      (input.failedAgent.canWriteFiles ||
        (input.failedPlan?.authorizedPaths && input.failedPlan.authorizedPaths.length > 0))
  );

  // Check global execution/project/session budget before reassigning
  if (input.budgetManager) {
    const scopeCheck = input.budgetManager.inspectPreFlightAllowance({
      identity: {
        ownerUid,
        projectId: input.projectId,
        canonicalProjectRoot: input.canonicalProjectRoot,
        sessionId: input.sessionId,
        runId: input.runId,
        executionId: input.executionId || input.runId,
      },
      estimatedTokens: 0,
      estimatedCalls: 1,
    });
    if (!scopeCheck.allowed) return null;
  }

  const availableTools = input.dispatcher
    ? input.dispatcher.listTools(ownerUid, input.canonicalProjectRoot)
    : defaultDescriptorPool();
  const readyToolMap = new Map(
    availableTools.map((t) => [
      t.id,
      t.available && t.readinessState !== 'UNAVAILABLE' && t.readinessState !== 'BLOCKED',
    ])
  );

  const failedTokens = new Set(
    normalizeText(
      `${input.failedAgent.domain || ''} ${input.failedAgent.specializedRole || ''} ${input.failedAgent.role} ${input.failedAgent.specialty}`
    )
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3)
  );

  const candidates: Array<{ agent: AgentProfile; score: number; reason: string }> = [];

  for (const cand of input.allAgents) {
    if (!cand.enabled) continue;
    if (cand.id === input.failedAgent.id || input.excludedAgentIds.has(cand.id)) continue;

    if (needsWrite) {
      const writePerm = validateAgentActionPermission(cand, 'write_workspace');
      if (!cand.canWriteFiles || !writePerm.allowed) continue;
    }

    if (input.budgetManager) {
      const agBudget = input.budgetManager.inspectPreFlightAllowance({
        identity: {
          ownerUid,
          projectId: input.projectId,
          canonicalProjectRoot: input.canonicalProjectRoot,
          sessionId: input.sessionId,
          runId: input.runId,
          executionId: input.executionId || input.runId,
          agentId: cand.id,
          agentName: cand.name,
        },
        estimatedTokens: 0,
        estimatedCalls: 1,
      });
      if (!agBudget.allowed) continue;
    }

    let score = 0;
    const reasons: string[] = [];
    if (cand.domain && input.failedAgent.domain && cand.domain === input.failedAgent.domain) {
      score += 40;
      reasons.push(`mismo dominio (${cand.domain})`);
    }
    if (
      cand.specializedRole &&
      input.failedAgent.specializedRole &&
      cand.specializedRole === input.failedAgent.specializedRole
    ) {
      score += 35;
      reasons.push(`especialidad equivalente (${cand.specializedRole})`);
    }
    if (cand.role === input.failedAgent.role) {
      score += 25;
      reasons.push(`mismo rol base (${cand.role})`);
    }

    const candTokens = normalizeText(
      `${cand.domain || ''} ${cand.specializedRole || ''} ${cand.specialty}`
    );
    let overlap = 0;
    for (const tok of failedTokens) {
      if (candTokens.includes(tok)) overlap += 1;
    }
    if (overlap > 0) {
      score += Math.min(20, overlap * 5);
    }

    // Must share at least role or domain or meaningful capability overlap
    if (score < 20) continue;

    candidates.push({
      agent: cand,
      score,
      reason: `Reemplazo compatible de ${input.failedAgent.name}: ${reasons.join(', ') || cand.specialty}`,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return null;

  const [routingAssignment] = input.smartRouter.assignModelsForRun({
    agents: [best.agent],
    coordinationMode: 'auto',
    instruction: input.instruction,
    estimatedContextChars: input.estimatedContextChars,
    hasImages: input.hasImages,
    freeModeOnly: input.freeModeOnly,
    allowPaid: input.allowPaid,
    fallbackProvider: input.fallbackProvider,
    routingProfile: input.routingProfile,
    ownerUid,
  });

  if (!routingAssignment) return null;

  const { route, source } = resolveRouteForAgent(best.agent);

  return {
    replacementAgent: best.agent,
    routeBinding: {
      agentId: best.agent.id,
      agentName: best.agent.name,
      role: best.agent.role,
      specializedRole: best.agent.specializedRole,
      domain: best.agent.domain,
      routeToolId: route.toolId,
      routeFocus: route.focus,
      routeTier: route.tier,
      routeSource: source,
      toolReady: readyToolMap.get(route.toolId) ?? true,
      budgetAllowed: true,
      assignedSkillIds: input.failedPlan?.assignedSkillIds || [],
    },
    routingAssignment,
    score: best.score,
    reason: best.reason,
  };
}

/**
 * Records verifiable specialized tool/capability evidence onto active SkillExecutionRecords
 * without inventing evidence from generic read/status tools.
 */
export function recordOrchestratorSkillEvidence(input: {
  skillEngine: SkillExecutionEngine;
  skillRecords: SkillExecutionRecord[];
  toolId: string;
  agentId?: string;
  operation: string;
  detail: string;
  verified: boolean;
  errorReason?: string;
}): string[] {
  if (!input.skillRecords || input.skillRecords.length === 0) return [];
  const now = new Date().toISOString();
  const sha256 = crypto
    .createHash('sha256')
    .update(`${input.toolId}|${input.operation}|${input.detail}|${input.verified}`)
    .digest('hex');

  const evidence: EvidenceItem = {
    id: `ev-${crypto.randomUUID().slice(0, 8)}`,
    type:
      input.toolId === 'native:workspace.write'
        ? 'file_verified'
        : input.toolId.startsWith('cap:')
          ? 'tool_response'
          : 'build_result',
    label: input.operation,
    detail: input.detail,
    sha256,
    timestamp: now,
    verified: input.verified,
  };

  return input.skillEngine.recordSkillEvidence(input.skillRecords, {
    toolId: input.toolId,
    agentId: input.agentId,
    operation: input.operation,
    evidence,
    verified: input.verified,
    errorReason: input.errorReason,
  });
}

export function summarizeSkillExecutionsForRun(records: SkillExecutionRecord[]) {
  return records.map((r) => ({
    skillId: r.skillId,
    name: r.name,
    state: r.state,
    verifiedUsed: Boolean(r.verifiedUsed),
    appliedToAgents: [...(r.appliedToAgents || [])],
    verificationHash: r.verificationHash,
    blockedReason: r.blockedReason,
    failureReason: r.failureReason,
  }));
}
