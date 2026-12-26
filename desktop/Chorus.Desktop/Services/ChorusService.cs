using Chorus.Desktop.Models;
using Microsoft.UI.Dispatching;

namespace Chorus.Desktop.Services;

internal enum LinkState
{
    Starting,
    Connected,
    Failed,
}

// 管理和 bridge 的连接：找 node 和 Chorus、启动、断了按退避重连。
// 所有事件都在界面线程上触发。
internal sealed class ChorusService
{
    public static ChorusService Instance { get; } = new();

    private DispatcherQueue? _ui;
    private AppSettings _settings = new();
    private string? _homeOverride;
    private BridgeClient? _bridge;
    private int _generation;
    private int _failures;
    private DateTime _connectedAt;

    public LinkState State { get; private set; } = LinkState.Starting;
    /// <summary>连不上时给人看的一句话</summary>
    public string? Problem { get; private set; }
    /// <summary>诊断细节（bridge 标准错误的末尾）</summary>
    public string? ProblemDetail { get; private set; }
    public ReadyInfo? Ready => _bridge?.Info;
    public ChangedEvent? Latest { get; private set; }
    public string Home { get; private set; } = Locator.DefaultHome();
    public string? NodePath { get; private set; }
    public string? CliPath { get; private set; }

    public event Action? StateChanged;
    public event Action<ChangedEvent>? DataChanged;

    public void Start(DispatcherQueue ui, AppSettings settings, string? homeOverride)
    {
        _ui = ui;
        _settings = settings;
        _homeOverride = homeOverride;
        Connect();
    }

    /// <summary>设置改了（数据目录、node 路径）或人点了「重试」</summary>
    public void Restart()
    {
        _failures = 0;
        Connect();
    }

    public void Stop()
    {
        _generation++;
        var old = _bridge;
        _bridge = null;
        old?.Dispose();
    }

    private void Connect()
    {
        var gen = ++_generation;
        var old = _bridge;
        _bridge = null;
        old?.Dispose();
        Latest = null;
        Home = Path.GetFullPath(_homeOverride ?? _settings.Home ?? Locator.DefaultHome());
        NodePath = Locator.FindNode(_settings);
        CliPath = Locator.FindCli(_settings);
        if (NodePath is null)
        {
            Fail("找不到 Node.js", "Chorus 需要 Node.js 24 或更新版本。装好后点「重试」，或者在设置里手动选 node.exe。", retry: false);
            return;
        }
        if (CliPath is null)
        {
            Fail("找不到 Chorus", "没找到 dist\\cli\\index.js。在 Chorus 仓库里构建一次，或者在设置里手动指定它的位置。", retry: false);
            return;
        }
        SetState(LinkState.Starting, null, null);
        BridgeClient bridge;
        try
        {
            bridge = BridgeClient.Start(NodePath, CliPath, Home);
        }
        catch (Exception ex)
        {
            Fail("Chorus 没能启动", ex.Message, retry: true);
            return;
        }
        _bridge = bridge;
        bridge.Ready += info => Post(() =>
        {
            if (gen != _generation) return;
            if (info.Protocol != 1)
            {
                Fail("Chorus 版本对不上", $"桌面应用认协议 1，这个 Chorus 是 {info.Protocol}。请把两边更新到同一版本。", retry: false);
                return;
            }
            _connectedAt = DateTime.UtcNow;
            Log.Info($"已连接 Chorus {info.Version}（node {info.NodeVersion}，数据目录 {info.Home}）");
            SetState(LinkState.Connected, null, null);
        });
        bridge.Changed += ev => Post(() =>
        {
            if (gen != _generation) return;
            Latest = ev;
            DataChanged?.Invoke(ev);
        });
        bridge.Exited += tail => Post(() =>
        {
            if (gen != _generation) return;
            _bridge = null;
            var detail = string.IsNullOrWhiteSpace(tail) ? null : tail;
            Fail("和 Chorus 的连接断了", detail ?? "bridge 进程退出了。", retry: true);
        });
    }

    private void Fail(string problem, string? detail, bool retry)
    {
        var lastLine = detail?.Split('\n').LastOrDefault(l => l.Trim().Length > 0);
        Log.Error(lastLine is null ? problem : $"{problem}：{lastLine}");
        SetState(LinkState.Failed, problem, detail);
        if (!retry) return;
        // 连上超过一分钟后才断的，从头退避；一直起不来的，越等越久
        if (_connectedAt != default && DateTime.UtcNow - _connectedAt > TimeSpan.FromMinutes(1)) _failures = 0;
        _connectedAt = default;
        var delays = new[] { 1, 2, 5, 10, 30, 60 };
        var delay = delays[Math.Min(_failures, delays.Length - 1)];
        _failures++;
        var gen = _generation;
        _ = Task.Delay(TimeSpan.FromSeconds(delay)).ContinueWith(_ => Post(() =>
        {
            if (gen == _generation && State == LinkState.Failed) Connect();
        }));
    }

    private void SetState(LinkState state, string? problem, string? detail)
    {
        State = state;
        Problem = problem;
        ProblemDetail = detail;
        StateChanged?.Invoke();
    }

    private void Post(Action a)
    {
        if (_ui is null) return;
        _ui.TryEnqueue(() => a());
    }

    public async Task<T> Call<T>(string method, object? parameters = null, int timeoutMs = 30_000)
    {
        var bridge = _bridge;
        if (bridge is null || State != LinkState.Connected)
        {
            // 刚启动还在握手：等它一下
            for (var i = 0; i < 50 && (bridge is null || State == LinkState.Starting); i++)
            {
                await Task.Delay(100);
                bridge = _bridge;
            }
            if (bridge is null || State != LinkState.Connected) throw new InvalidOperationException(Problem ?? "还没连上 Chorus");
        }
        return await bridge.CallAsync<T>(method, parameters, timeoutMs);
    }
}
