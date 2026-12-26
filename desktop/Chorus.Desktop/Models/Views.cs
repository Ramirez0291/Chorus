using System.Text.Json;

namespace Chorus.Desktop.Models;

// 和 src/panel/types.ts 一一对应（那边是契约，这边只是照抄形状）。
// 标了「不可信」的字段来自 worker 或别的 Agent：界面里只能当纯文本显示，不能拼进命令。

public sealed class CommandAction
{
    public string Label { get; set; } = "";
    public string Command { get; set; } = "";
    public string? Hint { get; set; }
}

public sealed class TokenUsage
{
    public long InputTokens { get; set; }
    public long CachedInputTokens { get; set; }
    public long OutputTokens { get; set; }
    public double? CostUsd { get; set; }
}

public sealed class GateView
{
    public string Command { get; set; } = "";
    public bool Passed { get; set; }
    public int? ExitCode { get; set; }
    public bool TimedOut { get; set; }
    public long? DurationMs { get; set; }
    public string? Output { get; set; }
}

public sealed class HandoffView
{
    public string Mode { get; set; } = "fresh";
    public long EstimatedTokens { get; set; }
    public int IncludedEntries { get; set; }
    public int DroppedEntries { get; set; }
}

public sealed class DispatchView
{
    public long DispatchId { get; set; }
    public string TaskId { get; set; } = "";
    public string TaskTitle { get; set; } = "";
    public string Vendor { get; set; } = "";
    public string Profile { get; set; } = "";
    public string Mode { get; set; } = "read";
    public string Status { get; set; } = "";
    public bool IsActive { get; set; }
    public string CreatedAt { get; set; } = "";
    public string? StartedAt { get; set; }
    public string? EndedAt { get; set; }
    public long? DurationMs { get; set; }
    public string? Summary { get; set; }
    public string? Error { get; set; }
    public bool HasQuestion { get; set; }
    public string? WorktreePath { get; set; }
    public string? Branch { get; set; }
    public string? Commit { get; set; }
    public string? DiffStat { get; set; }
    public int? FilesChanged { get; set; }
    public List<GateView> Gates { get; set; } = new();
    public HandoffView? Handoff { get; set; }
    public bool? Resumed { get; set; }
    public string? Model { get; set; }
    public string? Effort { get; set; }
    public TokenUsage? Usage { get; set; }
    public int StaleRejections { get; set; }
}

public sealed class AttentionItem
{
    public string Key { get; set; } = "";
    public string Kind { get; set; } = "";
    public string Tone { get; set; } = "caution";
    public string TaskId { get; set; } = "";
    public string TaskTitle { get; set; } = "";
    public long? DispatchId { get; set; }
    public string? Vendor { get; set; }
    public string Title { get; set; } = "";
    public string? Detail { get; set; }
    public string CreatedAt { get; set; } = "";
    public string? ExpiresAt { get; set; }
    public List<CommandAction> Actions { get; set; } = new();

    public string? ApprovalId => Kind == "approval" && Key.StartsWith("approval:") ? Key["approval:".Length..] : null;
}

public sealed class TaskCounts
{
    public int Dispatches { get; set; }
    public int Running { get; set; }
    public int Succeeded { get; set; }
    public int Failed { get; set; }
    public int Unknown { get; set; }
    public int PendingApprovals { get; set; }
    public int OpenQuestions { get; set; }
}

public class TaskSummaryView
{
    public string TaskId { get; set; } = "";
    public string Title { get; set; } = "";
    public string Goal { get; set; } = "";
    public string Status { get; set; } = "open";
    public string Coordinator { get; set; } = "";
    public string? RepoPath { get; set; }
    public string? BaseRef { get; set; }
    public List<string> Gates { get; set; } = new();
    public string CreatedAt { get; set; } = "";
    public string UpdatedAt { get; set; } = "";
    public long? ActiveDispatchId { get; set; }
    public bool CircuitOpen { get; set; }
    public int RecentFailures { get; set; }
    public TaskCounts Counts { get; set; } = new();
    public DispatchView? LastDispatch { get; set; }
}

public sealed class BoardEntryView
{
    public long Seq { get; set; }
    public string EntryId { get; set; } = "";
    public string Kind { get; set; } = "";
    public string Body { get; set; } = "";
    public List<string> Refs { get; set; } = new();
    public string Status { get; set; } = "open";
    public string Author { get; set; } = "";
    /// <summary>写给哪个 worker 的留言；写给所有人的为 null</summary>
    public string? To { get; set; }
    public long? DispatchId { get; set; }
    public string CreatedAt { get; set; } = "";
}

public sealed class ApprovalView
{
    public string ApprovalId { get; set; } = "";
    public string TaskId { get; set; } = "";
    public string TaskTitle { get; set; } = "";
    public long? DispatchId { get; set; }
    public string Kind { get; set; } = "";
    public string Action { get; set; } = "";
    public string Scope { get; set; } = "";
    public string Status { get; set; } = "pending";
    public string? DecidedBy { get; set; }
    public string? DecidedVia { get; set; }
    public string CreatedAt { get; set; } = "";
    public string ExpiresAt { get; set; } = "";
    public string? DecidedAt { get; set; }
    public List<CommandAction> Actions { get; set; } = new();
}

public sealed class SessionCursorView
{
    public string Vendor { get; set; } = "";
    public string Profile { get; set; } = "";
    public string NativeSessionId { get; set; } = "";
    public string Workdir { get; set; } = "";
    public long LastSyncedBoardSeq { get; set; }
    public int BehindBy { get; set; }
    public string UpdatedAt { get; set; } = "";
}

public sealed class OmittedCounts
{
    public int Dispatches { get; set; }
    public int BoardEntries { get; set; }
    public int Approvals { get; set; }
}

public sealed class TaskDetailView : TaskSummaryView
{
    public List<BoardEntryView> Board { get; set; } = new();
    public List<DispatchView> Dispatches { get; set; } = new();
    public OmittedCounts Omitted { get; set; } = new();
    public List<ApprovalView> Approvals { get; set; } = new();
    public List<SessionCursorView> Sessions { get; set; } = new();
    public List<CommandAction> Actions { get; set; } = new();
}

public sealed class OverviewTotals
{
    public int OpenTasks { get; set; }
    public int Running { get; set; }
    public int Attention { get; set; }
    public int Dispatches24h { get; set; }
    public int Failed24h { get; set; }
    public long Tokens24h { get; set; }
    public double? CostUsd24h { get; set; }
}

public sealed class OverviewView
{
    public string GeneratedAt { get; set; } = "";
    public string Home { get; set; } = "";
    public bool IsDefaultHome { get; set; }
    public List<AttentionItem> Attention { get; set; } = new();
    public List<DispatchView> Running { get; set; } = new();
    public List<DispatchView> Recent { get; set; } = new();
    public List<TaskSummaryView> Tasks { get; set; } = new();
    public OverviewTotals Totals { get; set; } = new();
    public List<CommandAction> StarterActions { get; set; } = new();
}

public sealed class DispatchPage
{
    public List<DispatchView> Items { get; set; } = new();
    public long? NextBefore { get; set; }
}

public sealed class AuditView
{
    public long Id { get; set; }
    public string Ts { get; set; } = "";
    public string? TaskId { get; set; }
    public long? DispatchId { get; set; }
    public string Event { get; set; } = "";
    public string Label { get; set; } = "";
    public string Tone { get; set; } = "data";
    public JsonElement Detail { get; set; }
}

public sealed class ActivityPage
{
    public List<AuditView> Items { get; set; } = new();
    public long? NextBefore { get; set; }
}

public sealed class DispatchDetailView
{
    public DispatchView Dispatch { get; set; } = new();
    public string? Instruction { get; set; }
    public long? TimeoutMs { get; set; }
    public string? FinalText { get; set; }
    public bool FinalTruncated { get; set; }
    public string? Diff { get; set; }
    public bool DiffTruncated { get; set; }
    public List<BoardEntryView> Board { get; set; } = new();
    public List<ApprovalView> Approvals { get; set; } = new();
    public List<AuditView> Events { get; set; } = new();
    public List<CommandAction> Actions { get; set; } = new();
}

public sealed class UsageBucket
{
    public int Dispatches { get; set; }
    public int Succeeded { get; set; }
    public int Failed { get; set; }
    public long InputTokens { get; set; }
    public long CachedInputTokens { get; set; }
    public long OutputTokens { get; set; }
    public double? CostUsd { get; set; }
    public long DurationMs { get; set; }
    public int WithoutUsage { get; set; }
}

public sealed class UsageDay
{
    public string Date { get; set; } = "";
    public Dictionary<string, UsageBucket> ByVendor { get; set; } = new();
}

public sealed class UsageReport
{
    public int Days { get; set; }
    public string From { get; set; } = "";
    public string To { get; set; } = "";
    public List<UsageDay> ByDay { get; set; } = new();
    public Dictionary<string, UsageBucket> ByVendor { get; set; } = new();
    public UsageBucket Total { get; set; } = new();
}

public class NativeTokenCounts
{
    public int Requests { get; set; }
    public long InputTokens { get; set; }
    public long CachedInputTokens { get; set; }
    public long OutputTokens { get; set; }
    public long Tokens => InputTokens + OutputTokens;
}

public sealed class NativeUsagePeriod : NativeTokenCounts
{
    public string Date { get; set; } = "";
    public Dictionary<string, long> ByVendor { get; set; } = new();
}

public sealed class NativeUsageModel : NativeTokenCounts
{
    public string Vendor { get; set; } = "";
    public string? Model { get; set; }
    public string? Effort { get; set; }
}

public sealed class NativeUsageEvent : NativeTokenCounts
{
    public string Vendor { get; set; } = "";
    public long At { get; set; }
    public string Session { get; set; } = "";
    public string? Model { get; set; }
    public string? Effort { get; set; }
    public string? Workspace { get; set; }
}

public sealed class NativeSessionSummary : NativeTokenCounts
{
    public string? Client { get; set; }
    public string Id { get; set; } = "";
    public string Vendor { get; set; } = "";
    public string Session { get; set; } = "";
    public string? Workspace { get; set; }
    public string? Cwd { get; set; }
    public string? Title { get; set; }
    public string? Model { get; set; }
    public string? Effort { get; set; }
    public long StartedAt { get; set; }
    public long LastAt { get; set; }
    public bool Active { get; set; }
}

public sealed class QuotaWindow
{
    public string Vendor { get; set; } = "";
    public string Key { get; set; } = "";
    public string Label { get; set; } = "";
    public int Minutes { get; set; }
    public double UsedPercent { get; set; }
    public string ResetsAt { get; set; } = "";
    public long ReportedAt { get; set; }
}

public sealed class ProviderQuotaStatus
{
    public string Vendor { get; set; } = "";
    public string Status { get; set; } = "unavailable";
    public string? Plan { get; set; }
    public string? Note { get; set; }
    public long? UpdatedAt { get; set; }
    public List<QuotaWindow> Windows { get; set; } = new();
}

public sealed class NativeUsageReport
{
    public bool Indexing { get; set; }
    public List<string> Sources { get; set; } = new();
    public List<string> Errors { get; set; } = new();
    public NativeTokenCounts Total { get; set; } = new();
    public List<NativeUsagePeriod> Daily { get; set; } = new();
    public List<NativeUsageModel> Models { get; set; } = new();
    public List<NativeUsageEvent> Recent { get; set; } = new();
    public List<QuotaWindow> Quotas { get; set; } = new();
    public List<NativeSessionSummary> Sessions { get; set; } = new();
    public List<ProviderQuotaStatus> ProviderQuotas { get; set; } = new();
    public Dictionary<string, List<string>> Observed { get; set; } = new();
}

public sealed class ProviderQuotasView
{
    public List<ProviderQuotaStatus> Providers { get; set; } = new();
    public Dictionary<string, ModelRoute> Routing { get; set; } = new();
}

public sealed class ModelRoute
{
    public string Vendor { get; set; } = "";
    public string Model { get; set; } = "";
    public string Effort { get; set; } = "";
}

public sealed class ModelRoutes
{
    public Dictionary<string, ModelRoute> Routes { get; set; } = new();
    public Dictionary<string, List<string>> Efforts { get; set; } = new();
}

public sealed class SettingOption
{
    public string Value { get; set; } = "";
    public string Label { get; set; } = "";
}

public sealed class SettingField
{
    public string Key { get; set; } = "";
    public string Group { get; set; } = "";
    public string Label { get; set; } = "";
    public string Help { get; set; } = "";
    public string Type { get; set; } = "string";
    public List<SettingOption>? Options { get; set; }
    public double? Min { get; set; }
    public double? Max { get; set; }
    public string? Placeholder { get; set; }
}

public sealed class LockedRule
{
    public string Title { get; set; } = "";
    public string Detail { get; set; } = "";
}

public sealed class AdapterCapabilities
{
    public bool Observable { get; set; }
    public bool Askable { get; set; }
    public bool Approvable { get; set; }
    public bool Interruptible { get; set; }
    public bool Resumable { get; set; }
}

public sealed class AdapterInfo
{
    public string Vendor { get; set; } = "";
    public string Bin { get; set; } = "";
    public bool Available { get; set; }
    public string? Version { get; set; }
    public AdapterCapabilities Capabilities { get; set; } = new();
}

public sealed class StorageInfo
{
    public string Home { get; set; } = "";
    public string ConfigPath { get; set; } = "";
    public long DbBytes { get; set; }
    public long LogsBytes { get; set; }
    public int Worktrees { get; set; }
    public int RunSpecs { get; set; }
}

public sealed class SettingsView
{
    /// <summary>ChorusConfig 原样保留成 JSON：字段按点分路径取值</summary>
    public JsonElement Values { get; set; }
    public JsonElement Defaults { get; set; }
    public List<SettingField> Fields { get; set; } = new();
    public List<LockedRule> Locked { get; set; } = new();
    public List<AdapterInfo> Adapters { get; set; } = new();
    public StorageInfo Storage { get; set; } = new();
    public List<AuditView> RecentChanges { get; set; } = new();
    public string EffectiveCliPrefix { get; set; } = "";
}

public sealed class Counts
{
    public int Attention { get; set; }
    public int Running { get; set; }
}

/// <summary>bridge 推来的 changed 事件</summary>
public sealed class ChangedEvent
{
    public string Rev { get; set; } = "";
    public string ServerTime { get; set; } = "";
    public Counts Counts { get; set; } = new();
    public List<AttentionItem> Attention { get; set; } = new();
}

/// <summary>bridge 启动时发的 ready</summary>
public sealed class ReadyInfo
{
    public int Protocol { get; set; }
    public string Version { get; set; } = "";
    public string Home { get; set; } = "";
    public bool IsDefaultHome { get; set; }
    public int Pid { get; set; }
    public string Node { get; set; } = "";
    public string NodeVersion { get; set; } = "";
    public string CliScript { get; set; } = "";
}

public sealed class BridgeError
{
    public string Code { get; set; } = "";
    public string Message { get; set; } = "";
    public string? Field { get; set; }
}

public sealed class BridgeException(BridgeError error) : Exception(error.Message)
{
    public BridgeError Error { get; } = error;
}

// ---- 集中本地记忆、Agent 人格、全局规则与环境诊断模型 ----

public sealed class MemoryItemView
{
    public string Id { get; set; } = "";
    public string Summary { get; set; } = "";
    public string Content { get; set; } = "";
    public string EvidenceExcerpt { get; set; } = "";
    public string Type { get; set; } = "fact";
    public string Zone { get; set; } = "work";
    public string Status { get; set; } = "active";
    public string Project { get; set; } = "";
    public List<string> Tags { get; set; } = new();
    public string Author { get; set; } = "";
    public string SourceAgent { get; set; } = "";
    public string EvidenceLevel { get; set; } = "agent_inferred";
    public int Confirmations { get; set; } = 1;
    public int TrustScore { get; set; }
    public string CreatedAt { get; set; } = "";
    public string EffectiveFrom { get; set; } = "";
    public string? SupersededAt { get; set; }
    public string? SupersededBy { get; set; }
    public string? SupersededReason { get; set; }
    public string? FilePath { get; set; }
}

public sealed class MissedEventView
{
    public string Timestamp { get; set; } = "";
    public string Agent { get; set; } = "";
    public string Topic { get; set; } = "";
    public string Reason { get; set; } = "";
}

public sealed class TopReadMemoryView
{
    public string Id { get; set; } = "";
    public string Summary { get; set; } = "";
    public string Project { get; set; } = "";
    public int Reads { get; set; }
}

public sealed class ProjectCountView
{
    public string Project { get; set; } = "";
    public int Count { get; set; }
}

public sealed class AgentCountView
{
    public string Agent { get; set; } = "";
    public int Count { get; set; }
}

public sealed class MemoryStatsView
{
    public int Total { get; set; }
    public int Active { get; set; }
    public int Superseded { get; set; }
    public int Disputed { get; set; }
    public int TodayCount { get; set; }
    public int PrivateCount { get; set; }
    public int WorkCount { get; set; }
    public Dictionary<string, int> ByType { get; set; } = new();
    public List<ProjectCountView> ByProject { get; set; } = new();
    public List<AgentCountView> ByAgent { get; set; } = new();
    public int ShallowChars { get; set; }
    public int ShallowLimit { get; set; } = 2000;
    public int MissedTotal { get; set; }
    public List<MissedEventView> RecentMissed { get; set; } = new();
    public List<TopReadMemoryView> TopReads { get; set; } = new();
    public int CorruptCount { get; set; }
}

/// <summary>整理时拿不准的一条，只带得出判断要看的几样</summary>
public sealed class TidyItemView
{
    public string Id { get; set; } = "";
    public string Summary { get; set; } = "";
    public string Content { get; set; } = "";
    public string Project { get; set; } = "";
    public string Zone { get; set; } = "work";
    public string EvidenceLevel { get; set; } = "agent_inferred";
    public int Confirmations { get; set; } = 1;
    public string CreatedAt { get; set; } = "";
}

public sealed class TidyPairView
{
    /// <summary>conflict 说法相反；alike 可能是一回事</summary>
    public string Kind { get; set; } = "alike";
    public string Why { get; set; } = "";
    /// <summary>建议留的在前，正好两条</summary>
    public List<TidyItemView> Items { get; set; } = new();
}

/// <summary>每天整理：最近一次做了什么，还有哪几对等本人拿主意</summary>
public sealed class MemoryTidyView
{
    public string? FinishedAt { get; set; }
    public int Merged { get; set; }
    public string? Trouble { get; set; }
    public List<TidyPairView> Pairs { get; set; } = new();
}

public sealed class MemoryOverviewView
{
    public string MemoryDir { get; set; } = "";
    public string Author { get; set; } = "";
    public bool AutoSyncCli { get; set; } = true;
    public MemoryStatsView Stats { get; set; } = new();
    public List<string> Projects { get; set; } = new();
    public List<MemoryItemView> Today { get; set; } = new();
    public List<MemoryItemView> Items { get; set; } = new();
    public string Shallow { get; set; } = "";
}

public sealed class McpSetupGuideView
{
    public string Agent { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string Title { get; set; } = "";
    public string Snippet { get; set; } = "";
    public string Note { get; set; } = "";
    public string? BootstrapPrompt { get; set; }
}

public sealed class AgentPersonaBindingView
{
    public string Agent { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public bool Enabled { get; set; } = true;
    public string Persona { get; set; } = "default";
    public bool Mcp { get; set; }
    public string? TargetPath { get; set; }
    public string SyncState { get; set; } = "not_synced";
    public bool HasLegacyBlocks { get; set; }
    public string ManagedBlockPreview { get; set; } = "";
    public List<string> Warnings { get; set; } = new();
    public McpSetupGuideView McpSetup { get; set; } = new();
}

public sealed class PersonaView
{
    public string Slug { get; set; } = "";
    public string Name { get; set; } = "";
    public string Description { get; set; } = "";
    public string Body { get; set; } = "";
    public string FilePath { get; set; } = "";
    public bool IsBuiltinDefault { get; set; }
    public List<string> AssignedAgents { get; set; } = new();
    public string? UpdatedAt { get; set; }
}

public sealed class PersonaPresetView
{
    public string Slug { get; set; } = "";
    public string Name { get; set; } = "";
    public string RoleTag { get; set; } = "";
    public string Description { get; set; } = "";
    public string RecommendedFor { get; set; } = "";
    public string Body { get; set; } = "";
}

public sealed class RuleView
{
    public string Slug { get; set; } = "";
    public string Title { get; set; } = "";
    public string Body { get; set; } = "";
    public string FilePath { get; set; } = "";
    public string? UpdatedAt { get; set; }
}

public sealed class PersonasOverviewView
{
    public string MemoryDir { get; set; } = "";
    public bool AutoSyncCli { get; set; } = true;
    public bool IsDefaultMemoryHome { get; set; }
    public List<AgentPersonaBindingView> Agents { get; set; } = new();
    public List<PersonaView> Personas { get; set; } = new();
    public List<PersonaPresetView> Presets { get; set; } = new();
    public List<RuleView> Rules { get; set; } = new();
}

public sealed class SyncResultItemView
{
    public string Agent { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string? TargetPath { get; set; }
    public string Action { get; set; } = "unchanged";
    public string? Reason { get; set; }
    public string? BackupPath { get; set; }
    public List<string> Warnings { get; set; } = new();
}

public sealed class SyncPersonasResponse
{
    public List<SyncResultItemView> Results { get; set; } = new();
    public PersonasOverviewView Overview { get; set; } = new();
}

public sealed class SkippedSecretView
{
    public string RelPath { get; set; } = "";
    public List<string> Rules { get; set; } = new();
}

public sealed class ImportMemoryReportView
{
    public string DetectedKind { get; set; } = "mem0sys";
    public string SourceDir { get; set; } = "";
    public string MemoryDir { get; set; } = "";
    public bool DryRun { get; set; }
    public int ImportedCount { get; set; }
    public List<string> ImportedRules { get; set; } = new();
    public List<string> RuleConflicts { get; set; } = new();
    public List<string> SkippedInbox { get; set; } = new();
    public List<string> SkippedDuplicates { get; set; } = new();
    public List<SkippedSecretView> SkippedSecrets { get; set; } = new();
    public List<string> ImportedPersonas { get; set; } = new();
    public List<string> PersonaConflicts { get; set; } = new();
}

public sealed class RebuildIndexResult
{
    public int Indexed { get; set; }
}

public sealed class RefreshShallowResult
{
    public string Shallow { get; set; } = "";
    public int Chars { get; set; }
}

public sealed class DoctorSummaryView
{
    public int Ok { get; set; }
    public int Warn { get; set; }
    public int Fail { get; set; }
}

public sealed class DoctorCheckView
{
    public string Id { get; set; } = "";
    public string Category { get; set; } = "";
    public string Title { get; set; } = "";
    public string Status { get; set; } = "ok";
    public string Detail { get; set; } = "";
    public string? FixHint { get; set; }
}

public sealed class DoctorReportView
{
    public string GeneratedAt { get; set; } = "";
    public string Home { get; set; } = "";
    public string MemoryDir { get; set; } = "";
    public DoctorSummaryView Summary { get; set; } = new();
    public List<DoctorCheckView> Checks { get; set; } = new();
    public List<McpSetupGuideView> McpGuides { get; set; } = new();
}
