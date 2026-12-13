// autonomous-orchestrator.ts
// MIT License © 2026 @shimrana00-ux

/**
 * SKILL REGISTRY
 * Manages isolated, plugin-based execution blocks.
 */
export interface SkillPayload {
  name: string;
  args: Record<string, unknown>;
}

export type SkillExecutor = (payload: SkillPayload) => Promise<unknown> | unknown;

export class SkillRegistry {
  private skills: Map<string, SkillExecutor> = new Map();

  public registerSkill(name: string, executor: SkillExecutor): void {
    if (this.skills.has(name)) {
      console.warn(`[SkillRegistry] Overwriting Skill: ${name}`);
    }
    this.skills.set(name, executor);
  }

  public async executeSkill(payload: SkillPayload): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const executor = this.skills.get(payload.name);
    if (!executor) {
      return { success: false, error: `Skill '${payload.name}' not found in registry.` };
    }
    try {
      const result = await executor(payload);
      return { success: true, data: result };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public getRegisteredSkills(): string[] {
    return Array.from(this.skills.keys());
  }
}

/**
 * HIERARCHICAL MEMORY CONTROLLER
 * Separates Episodic (Timeline), Semantic (Facts/Rules), and Active Working State.
 */
export interface EpisodicEvent {
  id: string;
  timestamp: number;
  actor: string;
  action: string;
  result?: unknown;
}

export class MemoryController {
  private workingState: Map<string, unknown> = new Map();
  private semanticMemory: Map<string, unknown> = new Map();
  private episodicMemory: EpisodicEvent[] = [];

  // Working Memory (Transient State)
  public setWorking(key: string, value: unknown): void {
    this.workingState.set(key, value);
  }

  public getWorking<T>(key: string): T | undefined {
    return this.workingState.get(key) as T | undefined;
  }

  public clearWorking(): void {
    this.workingState.clear();
  }

  // Semantic Memory (Long-term Facts & Rules)
  public setSemantic(key: string, value: unknown): void {
    this.semanticMemory.set(key, value);
  }

  public getSemantic<T>(key: string): T | undefined {
    return this.semanticMemory.get(key) as T | undefined;
  }

  // Episodic Memory (Action Timeline)
  public recordEpisode(actor: string, action: string, result?: unknown): string {
    const id = Math.random().toString(36).substring(2, 9);
    this.episodicMemory.push({
      id,
      timestamp: Date.now(),
      actor,
      action,
      result,
    });
    return id;
  }

  public getHistory(limit = 50): EpisodicEvent[] {
    return this.episodicMemory.slice(-limit);
  }
}

/**
 * SPECIALIZED AGENT WORKER
 * Executes isolated tasks within strict context boundaries.
 */
export interface Task {
  id: string;
  skillName: string;
  payload: Record<string, unknown>;
  dependencyIds?: string[];
}

export interface TaskResult {
  taskId: string;
  workerId: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export class AgentWorker {
  constructor(
    public readonly id: string,
    public readonly role: string,
    private skillRegistry: SkillRegistry,
    private memory: MemoryController
  ) {}

  public async executeTask(task: Task): Promise<TaskResult> {
    const start = performance.now();
    this.memory.recordEpisode(this.id, `Started Task: ${task.id} (${task.skillName})`);

    const result = await this.skillRegistry.executeSkill({
      name: task.skillName,
      args: { ...task.payload, _workerId: this.id, _timestamp: Date.now() },
    });

    const elapsed = (performance.now() - start).toFixed(2);
    this.memory.recordEpisode(this.id, `Completed Task: ${task.id} in ${elapsed}ms`, result.error || result.data);

    if (!result.success) {
      return {
        taskId: task.id,
        workerId: this.id,
        success: false,
        error: result.error,
      };
    }

    return {
      taskId: task.id,
      workerId: this.id,
      success: true,
      data: result.data,
    };
  }
}

/**
 * MULTI-AGENT COORDINATOR
 * Manages pools of workers, assigns tasks, and enforces context boundaries.
 */
export class AgentCoordinator {
  private workers: Map<string, AgentWorker> = new Map();
  private taskQueue: Task[] = [];
  private completedTasks: Map<string, TaskResult> = new Map();

  constructor(private memory: MemoryController) {}

  public registerWorker(worker: AgentWorker): void {
    this.workers.set(worker.id, worker);
    this.memory.recordEpisode('Coordinator', `Registered Worker: ${worker.id} as [${worker.role}]`);
  }

  public enqueueTask(task: Task): void {
    this.taskQueue.push(task);
  }

  public async coordinateStep(): Promise<TaskResult[]> {
    if (this.taskQueue.length === 0) return [];

    // Filter tasks whose dependencies are met or have no dependencies
    const readyTasks = this.taskQueue.filter((t) => {
      if (!t.dependencyIds || t.dependencyIds.length === 0) return true;
      return t.dependencyIds.every((id) => this.completedTasks.has(id));
    });

    if (readyTasks.length === 0) return [];

    const batch: Task[] = [];
    readyTasks.forEach((rt) => {
      batch.push(rt);
      this.taskQueue = this.taskQueue.filter((item) => item.id !== rt.id);
    });

    const runnerPromises = batch.map(async (task) => {
      const worker = this.selectWorkerForSkill(task.skillName);
      const res = await worker.executeTask(task);
      this.completedTasks.set(res.taskId, res);
      return res;
    });

    return Promise.all(runnerPromises);
  }

  private selectWorkerForSkill(_skillName: string): AgentWorker {
    // Round-robin or strict load balancing
    const workerNodes = Array.from(this.workers.values());
    if (workerNodes.length === 0) throw new Error('No workers registered to coordinator.');
    return workerNodes[Math.floor(Math.random() * workerNodes.length)];
  }

  public getTaskStatus(taskId: string): TaskResult | undefined {
    return this.completedTasks.get(taskId);
  }

  public isQueueEmpty(): boolean {
    return this.taskQueue.length === 0;
  }
}

/**
 * CORE ORCHESTRATION ENGINE (EVENT LOOP)
 */
export class AutonoumousOrchestrator {
  public registry = new SkillRegistry();
  public memory = new MemoryController();
  public coordinator = new AgentCoordinator(this.memory);
  private isRunning = false;

  public registerWorker(id: string, role: string): AgentWorker {
    const worker = new AgentWorker(id, role, this.registry, this.memory);
    this.coordinator.registerWorker(worker);
    return worker;
  }

  public async startLoop(onTick?: (results: TaskResult[]) => void): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.memory.recordEpisode('Orchestrator', 'Loop Started');

    while (this.isRunning && !this.coordinator.isQueueEmpty()) {
      const stepResults = await this.coordinator.coordinateStep();
      if (stepResults.length > 0 && onTick) {
        onTick(stepResults);
      }
      // Non-blocking tick yield
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    this.isRunning = false;
    this.memory.recordEpisode('Orchestrator', 'Loop Terminated');
  }

  public stopLoop(): void {
    this.isRunning = false;
  }
}
