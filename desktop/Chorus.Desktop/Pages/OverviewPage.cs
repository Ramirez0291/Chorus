using Chorus.Desktop.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

// 概览：先看「需要你」，再看正在跑的，然后是最近一天的数字、进行中的任务和刚结束的派遣
internal sealed class OverviewPage : PageBase
{
    public OverviewPage() : base() { }

    protected override async Task Load()
    {
        var o = await Svc.Call<OverviewView>("overview");
        if (Unchanged(o)) return;
        Begin();

        if (o.Tasks.Count == 0 && o.Recent.Count == 0 && o.Running.Count == 0 && o.Attention.Count == 0)
        {
            RenderWelcome(o);
            return;
        }

        Add(Ui.SectionHeader("需要你", o.Attention.Count > 0 ? $"{o.Attention.Count} 项" : null));
        if (o.Attention.Count == 0)
            Add(Ui.Group(Ui.Row(Ui.WithIcon(Ui.Icon("", "IconSuccess"), Ui.V(2, Ui.Strong("没有需要你处理的事"), Ui.Caption("出现审批、追问、失败、熔断或停工时会列在这里，托盘图标也会亮红点。"))))));
        else
            Add(Ui.Group(o.Attention.Select(a => Parts.Attention(a, Tickers))));

        Add(Ui.SectionHeader("正在运行", o.Running.Count > 0 ? $"{o.Running.Count} 个" : "没有"));
        if (o.Running.Count > 0) Add(Ui.Group(o.Running.Select(d => Parts.DispatchRow(d, showTask: true, Tickers))));

        var t = o.Totals;
        Add(Ui.SectionHeader("最近 24 小时"));
        Add(Ui.StatStrip(
            ("派遣", t.Dispatches24h.ToString(), null, null),
            ("失败", t.Failed24h.ToString(), null, t.Failed24h > 0 ? Tone.Critical : null),
            ("Token", Fmt.Tokens(t.Tokens24h), "输入（含缓存命中）加输出", null),
            ("花费", Fmt.Cost(t.CostUsd24h), "只有 Claude 的 CLI 上报费用；Codex、agy 走订阅，没有金额", null),
            ("进行中的任务", t.OpenTasks.ToString(), null, null)));

        if (o.Tasks.Count > 0)
        {
            var all = new HyperlinkButton { Content = "全部任务", Padding = new Thickness(6, 2, 6, 2) };
            all.Click += (_, _) => App.Instance.Window!.GoTo("tasks");
            Add(Ui.SectionHeader("进行中的任务", $"{o.Tasks.Count} 个", all));
            Add(Ui.Group(o.Tasks.Take(6).Select(Parts.TaskRow)));
        }

        if (o.Recent.Count > 0)
        {
            var more = new HyperlinkButton { Content = "全部历史", Padding = new Thickness(6, 2, 6, 2) };
            more.Click += (_, _) => App.Instance.Window!.GoTo("history");
            Add(Ui.SectionHeader("最近结束", null, more));
            Add(Ui.Group(o.Recent.Select(d => Parts.DispatchRow(d, showTask: true, Tickers))));
        }

        if (!o.IsDefaultHome) Add(new TextBlock { Text = $"数据目录：{o.Home}", Style = Ui.S("CaptionSecondary"), Margin = new Thickness(2, 12, 2, 0), IsTextSelectionEnabled = true });
    }

    private void RenderWelcome(OverviewView o)
    {
        Add(Ui.SectionHeader("还没有任务"));
        var intro = Ui.V(10,
            Ui.Text("Chorus 记下你让各家 Agent（Codex、Claude、agy）协作的任务：谁在做、做到哪、在等谁。", null),
            Ui.Text("通常由你的主 Agent 通过 MCP 建任务、派活，不用你动手。想自己试一下，可以在终端里建第一个：", "SecondaryText"),
            Ui.CommandList(o.StarterActions),
            Ui.Caption($"数据目录：{o.Home}"));
        Add(Ui.Group(Ui.Row(intro)));
        Add(new TextBlock { Text = "关掉这个窗口后，Chorus 会留在通知区域（托盘）里。新审批会在屏幕右下角弹一张小卡片，追问、失败这类事发系统通知。想看别的数据目录，到设置里换。", Style = Ui.S("CaptionSecondary"), TextWrapping = TextWrapping.Wrap, Margin = new Thickness(2, 8, 2, 0) });
    }
}
