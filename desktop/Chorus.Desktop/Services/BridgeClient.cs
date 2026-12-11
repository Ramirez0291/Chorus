using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Chorus.Desktop.Models;

namespace Chorus.Desktop.Services;

internal static class Json
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}

// 和 node dist/cli/index.js bridge 子进程对话：标准输入写请求，标准输出读回复和事件，一行一个 JSON。
// 管道只有本进程拿得到，不开端口、不需要登录。子进程放进作业对象，应用退出（哪怕崩溃）它也跟着结束。
internal sealed class BridgeClient : IDisposable
{
    private readonly Process _proc;
    private readonly ConcurrentDictionary<int, TaskCompletionSource<JsonElement>> _pending = new();
    private readonly object _writeLock = new();
    private readonly LinkedList<string> _stderrTail = new();
    private int _nextId;
    private int _exited;

    public ReadyInfo? Info { get; private set; }
    public event Action<ReadyInfo>? Ready;
    public event Action<ChangedEvent>? Changed;
    /// <summary>子进程结束（参数是标准错误的末尾几行，用来诊断）</summary>
    public event Action<string>? Exited;

    private BridgeClient(Process proc)
    {
        _proc = proc;
    }

    public static BridgeClient Start(string node, string cliScript, string home)
    {
        var utf8 = new UTF8Encoding(false);
        var psi = new ProcessStartInfo
        {
            FileName = node,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = utf8,
            StandardOutputEncoding = utf8,
            StandardErrorEncoding = utf8,
            // 工作目录放在 Chorus 自己的目录，不放在应用目录或任何仓库里
            WorkingDirectory = Path.GetDirectoryName(Path.GetDirectoryName(Path.GetDirectoryName(cliScript)!)!)!,
        };
        psi.ArgumentList.Add(cliScript);
        psi.ArgumentList.Add("bridge");
        psi.ArgumentList.Add("--home");
        psi.ArgumentList.Add(home);
        var proc = Process.Start(psi) ?? throw new InvalidOperationException("node 没能启动");
        try
        {
            Native.KillWithApp(proc.Handle);
        }
        catch
        {
            // 放不进作业对象也能用，只是应用崩溃时可能留下子进程；它读到标准输入关闭也会自己退出
        }
        var client = new BridgeClient(proc);
        proc.StandardInput.NewLine = "\n";
        proc.StandardInput.AutoFlush = true;
        _ = Task.Run(client.ReadStdout);
        _ = Task.Run(client.ReadStderr);
        return client;
    }

    public string StderrTail()
    {
        lock (_stderrTail) return string.Join("\n", _stderrTail);
    }

    private async Task ReadStdout()
    {
        try
        {
            while (true)
            {
                var line = await _proc.StandardOutput.ReadLineAsync().ConfigureAwait(false);
                if (line is null) break;
                HandleLine(line);
            }
        }
        catch
        {
            // 管道断了：当作进程结束处理
        }
        try
        {
            await _proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false);
        }
        catch
        {
            // 等不到就算了
        }
        OnExited();
    }

    private async Task ReadStderr()
    {
        try
        {
            while (true)
            {
                var line = await _proc.StandardError.ReadLineAsync().ConfigureAwait(false);
                if (line is null) break;
                lock (_stderrTail)
                {
                    _stderrTail.AddLast(line);
                    while (_stderrTail.Count > 30) _stderrTail.RemoveFirst();
                }
            }
        }
        catch
        {
            // 忽略
        }
    }

    private void HandleLine(string line)
    {
        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(line);
        }
        catch
        {
            return; // 不是协议行（不该出现），丢掉
        }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("type", out var typeEl)) return;
            switch (typeEl.GetString())
            {
                case "ready":
                    Info = root.Deserialize<ReadyInfo>(Json.Options);
                    if (Info is not null) Ready?.Invoke(Info);
                    break;
                case "changed":
                    var ev = root.Deserialize<ChangedEvent>(Json.Options);
                    if (ev is not null) Changed?.Invoke(ev);
                    break;
                case "result":
                    if (TryTakePending(root, out var ok)) ok.TrySetResult(root.TryGetProperty("result", out var r) ? r.Clone() : default);
                    break;
                case "error":
                    var err = root.TryGetProperty("error", out var e) ? e.Deserialize<BridgeError>(Json.Options) : null;
                    if (TryTakePending(root, out var bad)) bad.TrySetException(new BridgeException(err ?? new BridgeError { Code = "internal", Message = "未知错误" }));
                    break;
            }
        }
    }

    private bool TryTakePending(JsonElement root, out TaskCompletionSource<JsonElement> tcs)
    {
        tcs = null!;
        return root.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.Number && idEl.TryGetInt32(out var id) && _pending.TryRemove(id, out tcs!);
    }

    private void OnExited()
    {
        if (Interlocked.Exchange(ref _exited, 1) == 1) return;
        foreach (var id in _pending.Keys)
        {
            if (_pending.TryRemove(id, out var tcs)) tcs.TrySetException(new InvalidOperationException("和 Chorus 的连接断了"));
        }
        Exited?.Invoke(StderrTail());
    }

    public async Task<T> CallAsync<T>(string method, object? parameters = null, int timeoutMs = 30_000)
    {
        if (_exited == 1) throw new InvalidOperationException("和 Chorus 的连接断了");
        var id = Interlocked.Increment(ref _nextId);
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;
        var line = JsonSerializer.Serialize(new Request(id, method, parameters), Json.Options);
        try
        {
            lock (_writeLock) _proc.StandardInput.WriteLine(line);
        }
        catch (Exception ex)
        {
            _pending.TryRemove(id, out _);
            throw new InvalidOperationException("和 Chorus 的连接断了", ex);
        }
        using var timeout = new CancellationTokenSource(timeoutMs);
        using var reg = timeout.Token.Register(() =>
        {
            if (_pending.TryRemove(id, out var t)) t.TrySetException(new TimeoutException($"{method} 超过 {timeoutMs / 1000} 秒没有回应"));
        });
        var el = await tcs.Task.ConfigureAwait(false);
        return el.Deserialize<T>(Json.Options)!;
    }

    private sealed record Request(int Id, string Method, [property: JsonPropertyName("params")] object? Params);

    public void Dispose()
    {
        // 先关标准输入，bridge 读到结尾会自己收尾退出；等一会儿还不走再强制结束
        try
        {
            _proc.StandardInput.Close();
        }
        catch
        {
            // 忽略
        }
        try
        {
            if (!_proc.WaitForExit(1500)) _proc.Kill(entireProcessTree: true);
        }
        catch
        {
            // 忽略
        }
        _proc.Dispose();
    }
}
