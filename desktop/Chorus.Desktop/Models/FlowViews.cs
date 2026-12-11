using System.Text.Json;

namespace Chorus.Desktop.Models;

// 和 src/flow/types.ts 一一对应的 C# 数据模型。
// 不可信文本字段一律按纯文本展示，不拼进命令或 HTML。

public sealed class FlowProjectSummary
{
    public string ProjectId { get; set; } = "";
    public string Name { get; set; } = "";
    public string? RepoRoot { get; set; }
    public string? GitCommonDir { get; set; }
    public bool IsGitRepo { get; set; }
    public string? BaseBranch { get; set; }
    public List<string> Vendors { get; set; } = new();
    public int SessionCount { get; set; }
    public int SubagentCount { get; set; }
    public int TaskCount { get; set; }
    public int DispatchCount { get; set; }
    public int ActiveCount { get; set; }
    public int UnmergedBranches { get; set; }
    public long TotalTokens { get; set; }
    public long FirstAt { get; set; }
    public long LastAt { get; set; }
}

public sealed class FlowNode
{
    public string Id { get; set; } = "";
    public string Kind { get; set; } = "";
    public string LaneId { get; set; } = "";
    public string Actor { get; set; } = "";
    public string? Vendor { get; set; }
    public string Label { get; set; } = "";
    public string? Subtitle { get; set; }
    public string? Summary { get; set; }
    public string Status { get; set; } = "ok";
    public long At { get; set; }
    public long? EndAt { get; set; }
    public long? AbsorbAt { get; set; }
    public long? DurationMs { get; set; }
    public long? Tokens { get; set; }
    public long? InputTokens { get; set; }
    public long? CachedInputTokens { get; set; }
    public long? OutputTokens { get; set; }
    public double? CostUsd { get; set; }
    public long? ReturnChars { get; set; }
    public string? WaveId { get; set; }
    public int? Depth { get; set; }
    public string? Model { get; set; }
    public string? Effort { get; set; }
    public string? Role { get; set; }
    public string? AgentType { get; set; }
    public string? RequestShape { get; set; }
    public string? SessionId { get; set; }
    public string? ParentNodeId { get; set; }
    public string? TaskId { get; set; }
    public long? DispatchId { get; set; }
    public string? DispatchMode { get; set; }
    public string? DispatchStatus { get; set; }
    public string? ApprovalId { get; set; }
    public string? DecidedVia { get; set; }
    public string? BoardEntryId { get; set; }
    public string? BoardKind { get; set; }
    public string? BoardStatus { get; set; }
    public string? MemoryId { get; set; }
    public string? MemoryZone { get; set; }
    public double? TrustScore { get; set; }
    public string? FilePath { get; set; }
    public string? RelPath { get; set; }
    public string? ArtifactKind { get; set; }
    public string? ArtifactStatus { get; set; }
    public List<string>? FilesTouched { get; set; }
    public int? FilesChanged { get; set; }
    public int? Insertions { get; set; }
    public int? Deletions { get; set; }
    public string? Branch { get; set; }
    public List<string>? Branches { get; set; }
    public string? CommitSha { get; set; }
    public string? ShortSha { get; set; }
    public List<string>? ParentShas { get; set; }
    public bool? IsMerge { get; set; }
    public bool? IsHead { get; set; }
    public bool? IsBase { get; set; }
    public bool? IsChorusCommit { get; set; }
    public bool? MergedIntoBase { get; set; }
    public bool? GatesPassed { get; set; }
    public string? GateSummary { get; set; }
    public int? StaleRejections { get; set; }
    public bool? Resumed { get; set; }
    public string? HandoffMode { get; set; }
}

public sealed class BurstWaveMember
{
    public string NodeId { get; set; } = "";
    public string Kind { get; set; } = "";
    public string Vendor { get; set; } = "";
    public string Label { get; set; } = "";
    public string? Role { get; set; }
    public string? Model { get; set; }
    public string Status { get; set; } = "ok";
    public long TSpawn { get; set; }
    public long? TFinish { get; set; }
    public long? TAbsorb { get; set; }
    public long? DurationMs { get; set; }
    public long Tokens { get; set; }
    public long ReturnChars { get; set; }
    public int FilesTouched { get; set; }
    public int OutputArtifacts { get; set; }
    public double ImpactScore { get; set; }
    public bool IsTopContributor { get; set; }
    public bool IsPruned { get; set; }
    public string? Summary { get; set; }
    public List<string> PeerTargets { get; set; } = new();
}

public sealed class BurstWave
{
    public string Id { get; set; } = "";
    public string NodeId { get; set; } = "";
    public string ParentNodeId { get; set; } = "";
    public string LaneId { get; set; } = "";
    public string Pattern { get; set; } = "";
    public string Label { get; set; } = "";
    public long StartedAt { get; set; }
    public long EndedAt { get; set; }
    public long DurationMs { get; set; }
    public int MemberCount { get; set; }
    public int SucceededCount { get; set; }
    public int FailedCount { get; set; }
    public int RunningCount { get; set; }
    public int CrossVendorCount { get; set; }
    public long TotalTokens { get; set; }
    public long TotalReturnChars { get; set; }
    public long SynthesisChars { get; set; }
    public double CompressionRatio { get; set; }
    public string? SynthesisNodeId { get; set; }
    public string? SynthesisSummary { get; set; }
    public List<string> OutputArtifactIds { get; set; } = new();
    public List<string> OutputMemoryIds { get; set; } = new();
    public List<string> TopContributors { get; set; } = new();
    public List<string> PrunedIds { get; set; } = new();
    public List<BurstWaveMember> Members { get; set; } = new();
}

public sealed class FlowVendorStat
{
    public int Sessions { get; set; }
    public int Subagents { get; set; }
    public int Dispatches { get; set; }
    public long Tokens { get; set; }
}

public sealed class FlowStats
{
    public int Sessions { get; set; }
    public int Subagents { get; set; }
    public int MaxSubagentDepth { get; set; }
    public int BurstWaves { get; set; }
    public int CrossVendorDispatches { get; set; }
    public int HumanInterventions { get; set; }
    public int ApprovalsTotal { get; set; }
    public int ApprovalsPending { get; set; }
    public int BoardEntries { get; set; }
    public int MemoryLinks { get; set; }
    public int FilesOutput { get; set; }
    public int DocArtifacts { get; set; }
    public int CommitsTotal { get; set; }
    public int CommitsMerged { get; set; }
    public int UnmergedBranches { get; set; }
    public int StaleFenced { get; set; }
    public long TotalTokens { get; set; }
    public Dictionary<string, FlowVendorStat> ByVendor { get; set; } = new();
}

public sealed class FlowNodeDetail
{
    public FlowNode Node { get; set; } = new();
    public string? FullText { get; set; }
    public bool FullTextTruncated { get; set; }
    public string? Instruction { get; set; }
    public string? DiffStat { get; set; }
    public string? DiffPreview { get; set; }
    public bool DiffTruncated { get; set; }
    public List<GateView> Gates { get; set; } = new();
    public HandoffView? Handoff { get; set; }
    public List<string> SoftMemoryIds { get; set; } = new();
    public BurstWave? Wave { get; set; }
    public List<string> UpstreamIds { get; set; } = new();
    public List<string> DownstreamIds { get; set; } = new();
    public List<CommandAction> Actions { get; set; } = new();
}

public sealed class FlowExportResult
{
    public string Format { get; set; } = "svg";
    public string Content { get; set; } = "";
    public string SuggestedName { get; set; } = "chorus-flow.svg";
    public int RedactedSecrets { get; set; }
}
