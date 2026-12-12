using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

// Agent 人格与规则工作室：
// 1. 为每个 Agent（Claude Code / Codex / Antigravity / Claude 桌面端）独立绑定人格并一键同步托管块；
// 2. 可视化创建、从内置角色模板生成、编辑与复制人格 Markdown；
// 3. 维护所有 Agent 共享的全局用户规则（rules/）并查看一键 MCP 接入指引。
internal sealed class PersonasPage : PageBase
{
    private PersonasOverviewView? _data;
    private string _selectedSlug = "default";
    private bool _hydrating;

    private readonly InfoBar _banner = new() { IsOpen = false, IsClosable = true, Margin = new Thickness(0, 0, 0, 4) };

    protected override bool RefreshOnDataChange => false;

    public PersonasPage()
    {
        var openDirBtn = new Button
        {
            Style = Ui.S("ToolButtonStyle"),
            Content = Ui.Icon("\uE8B7", "IconSecondary", 14),
        };
        ToolTipService.SetToolTip(openDirBtn, "打开人格与记忆目录");
        openDirBtn.Click += (_, _) =>
        {
            if (!string.IsNullOrEmpty(_data?.MemoryDir)) Terminal.OpenFolder(_data.MemoryDir);
        };

        var syncAllBtn = new Button
        {
            Style = Ui.S("AccentButtonStyle"),
            Content = Ui.H(6, Ui.Icon("\uE895", null, 12), new TextBlock { Text = "立即同步全部", FontSize = 12 }),
            Padding = new Thickness(12, 5, 12, 5),
        };
        ToolTipService.SetToolTip(syncAllBtn, "把各 Agent 绑定的人格、全局规则和浅层记忆快照同步进它们的指令文件托管块");
        syncAllBtn.Click += async (_, _) => await RunSyncAsync(removeLegacy: false);

        HeaderLeft.Children.Add(Ui.Strong("Agent 人格与全局规则", wrap: false));
        var connect = new Button { Content = "自动配置 MCP" };
        connect.Click += async (_,_) => await ConnectClients();
        HeaderRight.Children.Add(connect);
        HeaderRight.Children.Add(openDirBtn);
        HeaderRight.Children.Add(syncAllBtn);
        UpdateHeaderVisibility();
    }

    private async Task ConnectClients()
    {
        try
        {
            if (_data?.IsDefaultMemoryHome != true)
            {
                ShowBanner(InfoBarSeverity.Informational, "请使用默认数据目录", "自定义目录不会更改客户端设置。");
                return;
            }
            var clients = await Svc.Call<List<string>>("detectedClients");
            if (clients.Count == 0)
            {
                ShowBanner(InfoBarSeverity.Informational, "未找到支持的命令行客户端", "可以用下方的「MCP 接入」查看手动配置方法。");
                return;
            }
            var body = Ui.V(8, Ui.Caption("选择平时发起协作的客户端。Chorus 会调用它们的命令行工具，在当前用户下注册本地 MCP 服务。所选客户端可调用协作和记忆工具。"));
            var boxes = clients.Select(v => new CheckBox { Content = Fmt.Vendor(v), Tag = v }).ToList();
            var dialog = new ContentDialog { Title = "连接常用的 Agent", Content = body, XamlRoot = XamlRoot,
                PrimaryButtonText = "配置所选客户端", IsPrimaryButtonEnabled = false, CloseButtonText = "取消" };
            foreach (var box in boxes)
            {
                body.Children.Add(box);
                box.Click += (_,_) => dialog.IsPrimaryButtonEnabled = boxes.Any(b => b.IsChecked == true);
            }
            if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
            var results = new List<string>();
            bool failed = false;
            foreach (var box in boxes.Where(b => b.IsChecked == true))
            {
                var agent = (string)box.Tag;
                try
                {
                    await Svc.Call<object>("connectClient", new { agent, confirm = true });
                    results.Add(Fmt.Vendor(agent) + " 已注册。重启客户端并打开新对话验证。");
                }
                catch (Exception ex) { failed = true; results.Add(Fmt.Vendor(agent) + " · " + ex.Message); }
            }
            await Refresh(force:true);
            ShowBanner(failed ? InfoBarSeverity.Warning : InfoBarSeverity.Success, "MCP 配置结果", string.Join("\n",results));
        }
        catch (Exception ex) { ShowErrorBanner("无法配置客户端",ex); }
    }

    protected override async Task Load()
    {
        var data = await Svc.Call<PersonasOverviewView>("personasOverview");
        _data = data;
        if (!data.Personas.Any(p => p.Slug == _selectedSlug))
        {
            _selectedSlug = data.Personas.FirstOrDefault()?.Slug ?? "default";
        }
        RenderAll(data);
    }

    private void RenderAll(PersonasOverviewView data)
    {
        _hydrating = true;
        try
        {
            if (_banner.Parent is Panel bp) bp.Children.Remove(_banner);
            Begin();
            Add(_banner);

            if (!data.IsDefaultMemoryHome)
            {
                Add(new InfoBar
                {
                    Severity = InfoBarSeverity.Informational,
                    Title = "当前使用自定义数据目录",
                    Message = $"可以编辑和预览人格。自动接入和全局指令同步已暂停。",
                    IsOpen = true,
                    IsClosable = false,
                    Margin = new Thickness(0, 0, 0, 4),
                });
            }

            RenderAgentsMatrix(data);
            RenderPersonaStudio(data);
            RenderRulesSection(data);
        }
        finally
        {
            _hydrating = false;
        }
    }

    // ==================== 1. Agent 人格绑定矩阵 ====================

    private void RenderAgentsMatrix(PersonasOverviewView data)
    {
        var anyLegacy = data.Agents.Any(a => a.HasLegacyBlocks);
        UIElement? right = null;
        if (anyLegacy)
        {
            var cleanBtn = new Button { Content = "清理旧 mem0sys/v0 块并同步", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
            cleanBtn.Click += async (_, _) => await RunSyncAsync(removeLegacy: true);
            right = cleanBtn;
        }

        Add(Ui.SectionHeader("各 Agent 人格绑定与指令同步", "改选下拉框后立即生效；区块外自定义内容原样保留", right));

        var rows = new List<UIElement>();
        foreach (var a in data.Agents)
        {
            var left = Ui.V(3,
                Ui.H(8,
                    Ui.VendorDot(a.Agent, 8),
                    Ui.Strong(a.DisplayName, wrap: false),
                    Ui.Badge(Fmt.SyncState(a.SyncState), Fmt.SyncStateTone(a.SyncState)),
                    a.Mcp ? Ui.Badge("MCP 已登记", Tone.Success) : Ui.Badge("未登记 MCP", Tone.Neutral),
                    a.HasLegacyBlocks ? Ui.Badge("发现旧块", Tone.Caution) : null),
                Ui.Caption(a.TargetPath is not null
                    ? $"指令文件：{a.TargetPath}"
                    : "无本地指令文件 · 经 MCP memory_bootstrap 工具加载人格与记忆"));

            if (a.Warnings.Count > 0 && (data.IsDefaultMemoryHome || a.SyncState != "skipped_non_default"))
            {
                left.Children.Add(Ui.Caption($"提示：{a.Warnings[0]}"));
            }

            var picker = new ComboBox { MinWidth = 172 };
            foreach (var p in data.Personas)
            {
                var item = new ComboBoxItem { Content = $"{p.Name} ({p.Slug})", Tag = p.Slug };
                picker.Items.Add(item);
                if (p.Slug == a.Persona) picker.SelectedItem = item;
            }
            picker.SelectionChanged += async (_, _) =>
            {
                if (_hydrating) return;
                if (picker.SelectedItem is ComboBoxItem it && it.Tag is string slug && slug != a.Persona)
                {
                    await UpdateAgentAsync(a.Agent, persona: slug);
                }
            };

            var toggle = new ToggleSwitch
            {
                IsOn = a.Enabled,
                OnContent = "",
                OffContent = "",
                MinWidth = 0,
                Margin = new Thickness(0, 0, -10, 0),
            };
            ToolTipService.SetToolTip(toggle, a.Enabled ? "关闭该 Agent 的托管同步" : "开启该 Agent 的托管同步");
            toggle.Toggled += async (_, _) =>
            {
                if (_hydrating) return;
                await UpdateAgentAsync(a.Agent, enabled: toggle.IsOn);
            };

            var previewBtn = new Button { Content = "预览", Padding = new Thickness(9, 4, 9, 4), FontSize = 12 };
            previewBtn.Click += async (_, _) => await ShowPreviewDialogAsync(a);

            var mcpBtn = new Button { Content = "MCP 接入", Padding = new Thickness(9, 4, 9, 4), FontSize = 12 };
            mcpBtn.Click += async (_, _) => await ShowMcpGuideDialogAsync(a);

            var controls = Ui.H(8, picker, previewBtn, mcpBtn, toggle);
            rows.Add(Ui.Row(Ui.Split(left, controls, 16)));
        }

        Add(Ui.Group(rows));
    }

    // ==================== 2. 人格库编辑器 ====================

    private void RenderPersonaStudio(PersonasOverviewView data)
    {
        var presetBtn = new Button { Content = "从模板创建…", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        presetBtn.Click += async (_, _) => await ShowPresetsGalleryDialogAsync(data);

        var newBtn = new Button { Content = "+ 新建空白人格", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        newBtn.Click += async (_, _) => await ShowNewPersonaDialogAsync();

        Add(Ui.SectionHeader("人格库编辑工作室", $"{data.Personas.Count} 个人格文件 · 存放在 personas/*.md", Ui.H(8, presetBtn, newBtn)));

        var split = new Grid { ColumnSpacing = 12 };
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(236) });
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        // 左侧人格列表（默认人格与正在使用的人格置顶，当前选中项立即可见）
        var orderedPersonas = data.Personas
            .OrderByDescending(p => p.IsBuiltinDefault)
            .ThenByDescending(p => p.AssignedAgents.Count)
            .ThenBy(p => p.Slug, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var listRows = new List<UIElement>();
        foreach (var p in orderedPersonas)
        {
            var isSel = p.Slug == _selectedSlug;
            var dots = Ui.H(4);
            foreach (var ag in p.AssignedAgents) dots.Children.Add(Ui.VendorDot(ag, 6));

            var rowContent = Ui.V(3,
                Ui.Split(Ui.Strong(p.Name, wrap: false), dots.Children.Count > 0 ? dots : null, 6),
                Ui.Caption(Ui.Meta(p.Slug, p.AssignedAgents.Count > 0 ? $"{p.AssignedAgents.Count} 个 Agent 使用中" : "未绑定"), wrap: false));

            var btn = new Button { Style = Ui.S("ListRowButtonStyle"), Content = rowContent };
            if (isSel)
            {
                btn.Background = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["SelectedSurfaceBrush"];
            }
            btn.Click += (_, _) =>
            {
                _selectedSlug = p.Slug;
                RenderAll(data);
            };
            listRows.Add(btn);
        }
        var leftCard = Ui.Group(listRows);
        leftCard.VerticalAlignment = VerticalAlignment.Top;
        split.Children.Add(leftCard);

        // 右侧编辑器
        var active = data.Personas.FirstOrDefault(p => p.Slug == _selectedSlug) ?? data.Personas.FirstOrDefault();
        if (active is not null)
        {
            var editorCard = BuildPersonaEditorCard(active, data);
            editorCard.VerticalAlignment = VerticalAlignment.Top;
            Grid.SetColumn(editorCard, 1);
            split.Children.Add(editorCard);
        }

        Add(split);
    }

    private FrameworkElement BuildPersonaEditorCard(PersonaView p, PersonasOverviewView data)
    {
        var nameBox = new TextBox { Header = "人格名称", Text = p.Name, HorizontalAlignment = HorizontalAlignment.Stretch };
        var descBox = new TextBox { Header = "一句话定位说明", Text = p.Description, PlaceholderText = "说明这个人格适合哪类任务…", HorizontalAlignment = HorizontalAlignment.Stretch };
        var bodyBox = new TextBox
        {
            Header = "人格正文（Markdown 指令，将同步到绑定 Agent 的指令块或 memory_bootstrap）",
            Text = p.Body,
            AcceptsReturn = true,
            TextWrapping = TextWrapping.Wrap,
            MinHeight = 200,
            MaxHeight = 360,
            FontFamily = (Microsoft.UI.Xaml.Media.FontFamily)Application.Current.Resources["MonoFont"],
            FontSize = 12.5,
        };
        ScrollViewer.SetVerticalScrollBarVisibility(bodyBox, ScrollBarVisibility.Auto);

        var topFields = new Grid { ColumnSpacing = 10 };
        topFields.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        topFields.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1.4, GridUnitType.Star) });
        topFields.Children.Add(nameBox);
        Grid.SetColumn(descBox, 1);
        topFields.Children.Add(descBox);

        // 一键应用到某个 Agent 的快捷芯片
        var quickBindRow = Ui.H(6, Ui.Caption("快捷绑定到：", wrap: false));
        foreach (var a in data.Agents)
        {
            var already = a.Persona == p.Slug;
            var chip = new Button
            {
                Content = Ui.H(5, Ui.VendorDot(a.Agent, 6), new TextBlock { Text = already ? $"{a.DisplayName} ✓" : a.DisplayName, FontSize = 11 }),
                Padding = new Thickness(8, 3, 8, 3),
                IsEnabled = !already,
            };
            chip.Click += async (_, _) => await UpdateAgentAsync(a.Agent, persona: p.Slug);
            quickBindRow.Children.Add(chip);
        }

        var saveBtn = new Button { Content = "保存人格", Style = Ui.S("AccentButtonStyle") };
        saveBtn.Click += async (_, _) =>
        {
            saveBtn.IsEnabled = false;
            try
            {
                var updated = await Svc.Call<PersonasOverviewView>("personaSave", new
                {
                    slug = p.Slug,
                    name = nameBox.Text.Trim(),
                    description = descBox.Text.Trim(),
                    body = bodyBox.Text,
                });
                _data = updated;
                ShowBanner(InfoBarSeverity.Success, $"已保存人格「{nameBox.Text.Trim()}」", "已更新 personas/" + p.Slug + ".md 并按配置触发同步。");
                RenderAll(updated);
            }
            catch (Exception ex)
            {
                ShowErrorBanner("保存人格失败", ex);
                saveBtn.IsEnabled = true;
            }
        };

        var dupBtn = new Button { Content = "复制副本" };
        dupBtn.Click += async (_, _) => await ShowDuplicatePersonaDialogAsync(p);

        var delBtn = new Button { Content = "删除", IsEnabled = !p.IsBuiltinDefault };
        ToolTipService.SetToolTip(delBtn, p.IsBuiltinDefault ? "默认人格 default 不可删除，但可直接编辑" : "删除后已绑定的 Agent 会自动回退到 default");
        delBtn.Click += async (_, _) => await ConfirmDeletePersonaAsync(p);

        var footer = Ui.Split(
            Ui.Caption($"标识：{p.Slug} · {p.FilePath}", wrap: false),
            Ui.H(8, dupBtn, delBtn, saveBtn),
            12);

        return Ui.Card(Ui.V(10, topFields, bodyBox, quickBindRow, footer), new Thickness(16, 14, 16, 14));
    }

    // ==================== 3. 全局用户规则（rules/） ====================

    private void RenderRulesSection(PersonasOverviewView data)
    {
        var addRuleBtn = new Button { Content = "+ 新建全局规则", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        addRuleBtn.Click += async (_, _) => await ShowRuleEditorDialogAsync(null);

        Add(Ui.SectionHeader("全局用户规则（rules/）", "对所有 Agent 统一生效的硬性习惯与规范，原样放在数据边界外", addRuleBtn));

        if (data.Rules.Count == 0)
        {
            Add(Ui.Empty("\uE8A5", "还没有全局用户规则", "例如代码风格要求、回复语言偏好、禁止事项等，适合写成全局规则让三家 Agent 共同遵守。"));
            return;
        }

        var rows = new List<UIElement>();
        foreach (var r in data.Rules)
        {
            var edit = new Button { Content = "编辑", Padding = new Thickness(9, 4, 9, 4), FontSize = 12 };
            edit.Click += async (_, _) => await ShowRuleEditorDialogAsync(r);

            var del = new Button { Content = "删除", Padding = new Thickness(9, 4, 9, 4), FontSize = 12 };
            del.Click += async (_, _) =>
            {
                try
                {
                    var updated = await Svc.Call<PersonasOverviewView>("ruleDelete", new { slug = r.Slug });
                    _data = updated;
                    ShowBanner(InfoBarSeverity.Success, $"已删除规则 {r.Slug}", "");
                    RenderAll(updated);
                }
                catch (Exception ex) { ShowErrorBanner("删除规则失败", ex); }
            };

            rows.Add(Ui.Row(Ui.Split(
                Ui.V(3,
                    Ui.H(8, Ui.Strong(r.Title, wrap: false), Ui.Badge($"{r.Slug}.md", Tone.Neutral)),
                    Ui.Text(Fmt.FirstLine(r.Body, 160), "CaptionSecondary", maxLines: 2)),
                Ui.H(6, edit, del),
                12)));
        }
        Add(Ui.Group(rows));
    }

    // ==================== 对话框与动作 ====================

    private async Task UpdateAgentAsync(string agent, string? persona = null, bool? enabled = null, bool? mcp = null)
    {
        try
        {
            var updated = await Svc.Call<PersonasOverviewView>("agentPersonaUpdate", new
            {
                agent,
                persona,
                enabled,
                mcp,
            });
            _data = updated;
            ShowBanner(InfoBarSeverity.Success, $"已更新 {Fmt.Vendor(agent)} 配置", persona is not null ? $"当前绑定人格：{persona}" : "设置已保存。");
            RenderAll(updated);
        }
        catch (Exception ex)
        {
            ShowErrorBanner("更新 Agent 配置失败", ex);
        }
    }

    private async Task RunSyncAsync(bool removeLegacy)
    {
        try
        {
            var res = await Svc.Call<SyncPersonasResponse>("personaSync", new { removeLegacy });
            _data = res.Overview;
            var summary = string.Join(" · ", res.Results.Select(r => $"{r.DisplayName}: {r.Action}"));
            ShowBanner(InfoBarSeverity.Success, removeLegacy ? "已清理旧块并完成同步" : "指令文件同步完成", summary);
            RenderAll(res.Overview);
        }
        catch (Exception ex)
        {
            ShowErrorBanner("同步失败", ex);
        }
    }

    private async Task ShowPresetsGalleryDialogAsync(PersonasOverviewView data)
    {
        var window = App.Instance.Window;
        if (window is null) return;

        var list = Ui.V(8);
        list.MinWidth = 500;
        ContentDialog? dialog = null;

        foreach (var preset in data.Presets)
        {
            var exists = data.Personas.Any(p => p.Slug == preset.Slug);
            var useBtn = new Button
            {
                Content = exists ? "覆盖更新" : "一键创建",
                Style = exists ? null : Ui.S("AccentButtonStyle"),
                Padding = new Thickness(10, 4, 10, 4),
                FontSize = 12,
            };
            useBtn.Click += async (_, _) =>
            {
                dialog?.Hide();
                try
                {
                    var updated = await Svc.Call<PersonasOverviewView>("personaCreateFromPreset", new { presetSlug = preset.Slug });
                    _data = updated;
                    _selectedSlug = preset.Slug;
                    ShowBanner(InfoBarSeverity.Success, $"已从模板创建人格「{preset.Name}」", preset.RecommendedFor);
                    RenderAll(updated);
                }
                catch (Exception ex) { ShowErrorBanner("从模板创建失败", ex); }
            };

            list.Children.Add(Ui.Card(Ui.Split(
                Ui.V(3,
                    Ui.H(8, Ui.Strong(preset.Name, wrap: false), Ui.Badge(preset.RoleTag, Tone.Accent), Ui.Caption(preset.Slug, wrap: false)),
                    Ui.Text(preset.Description, "CaptionSecondary"),
                    Ui.Caption(preset.RecommendedFor)),
                useBtn, 12), new Thickness(14, 10, 14, 10)));
        }

        dialog = new ContentDialog
        {
            Title = "精选角色人格模板库",
            Content = new ScrollViewer { Content = list, MaxHeight = 480 },
            CloseButtonText = "关闭",
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        await dialog.ShowAsync();
    }

    private async Task ShowNewPersonaDialogAsync()
    {
        var window = App.Instance.Window;
        if (window is null) return;

        var slugBox = new TextBox { Header = "唯一标识（slug，小写字母/数字/短横线）", PlaceholderText = "例如：frontend-lead" };
        var nameBox = new TextBox { Header = "显示名称", PlaceholderText = "例如：前端体验负责人" };
        var descBox = new TextBox { Header = "简短说明（可选）", PlaceholderText = "例如：专注 UI 细节、可访问性与组件一致性" };
        var bodyBox = new TextBox { Header = "人格指令正文", PlaceholderText = "- 写清沟通风格、工程习惯、关注重点…", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 120 };

        var panel = Ui.V(10, slugBox, nameBox, descBox, bodyBox);
        panel.MinWidth = 460;

        var dialog = new ContentDialog
        {
            Title = "新建自定义人格",
            Content = new ScrollViewer { Content = panel, MaxHeight = 500 },
            PrimaryButtonText = "创建并保存",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;

        try
        {
            var slug = slugBox.Text.Trim().ToLowerInvariant();
            var updated = await Svc.Call<PersonasOverviewView>("personaSave", new
            {
                slug,
                name = string.IsNullOrWhiteSpace(nameBox.Text) ? slug : nameBox.Text.Trim(),
                description = descBox.Text.Trim(),
                body = bodyBox.Text,
            });
            _data = updated;
            _selectedSlug = slug;
            ShowBanner(InfoBarSeverity.Success, $"已新建人格「{slug}」", "现在可以在上方将其分配给任意 Agent。");
            RenderAll(updated);
        }
        catch (Exception ex) { ShowErrorBanner("新建人格失败", ex); }
    }

    private async Task ShowDuplicatePersonaDialogAsync(PersonaView source)
    {
        var window = App.Instance.Window;
        if (window is null) return;

        var slugBox = new TextBox { Header = "新标识（slug）", Text = $"{source.Slug}-copy" };
        var nameBox = new TextBox { Header = "新名称", Text = $"{source.Name}（副本）" };
        var panel = Ui.V(10, slugBox, nameBox);
        panel.MinWidth = 380;

        var dialog = new ContentDialog
        {
            Title = $"复制人格「{source.Name}」",
            Content = panel,
            PrimaryButtonText = "复制",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;

        try
        {
            var targetSlug = slugBox.Text.Trim().ToLowerInvariant();
            var updated = await Svc.Call<PersonasOverviewView>("personaDuplicate", new
            {
                fromSlug = source.Slug,
                newSlug = targetSlug,
                newName = nameBox.Text.Trim(),
            });
            _data = updated;
            _selectedSlug = targetSlug;
            ShowBanner(InfoBarSeverity.Success, $"已复制为「{targetSlug}」", "");
            RenderAll(updated);
        }
        catch (Exception ex) { ShowErrorBanner("复制人格失败", ex); }
    }

    private async Task ConfirmDeletePersonaAsync(PersonaView p)
    {
        var window = App.Instance.Window;
        if (window is null) return;
        var dialog = new ContentDialog
        {
            Title = $"删除人格「{p.Name}」？",
            Content = Ui.Text($"将删除 personas/{p.Slug}.md。当前使用它的 Agent 会自动切回 default 默认人格。"),
            PrimaryButtonText = "删除",
            CloseButtonText = "取消",
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;

        try
        {
            var updated = await Svc.Call<PersonasOverviewView>("personaDelete", new { slug = p.Slug });
            _data = updated;
            _selectedSlug = "default";
            ShowBanner(InfoBarSeverity.Success, $"已删除人格「{p.Name}」", "");
            RenderAll(updated);
        }
        catch (Exception ex) { ShowErrorBanner("删除人格失败", ex); }
    }

    private async Task ShowPreviewDialogAsync(AgentPersonaBindingView a)
    {
        var window = App.Instance.Window;
        if (window is null) return;
        var content = Ui.V(8,
            Ui.Caption(a.TargetPath is not null ? $"将写入：{a.TargetPath} 的 <!-- BEGIN chorus-memory --> 托管块" : "经 MCP memory_bootstrap 返回给该客户端"),
            Ui.Code(a.ManagedBlockPreview));
        content.MinWidth = 540;
        var dialog = new ContentDialog
        {
            Title = $"{a.DisplayName} 托管块预览",
            Content = new ScrollViewer { Content = content, MaxHeight = 500 },
            PrimaryButtonText = "复制全文",
            CloseButtonText = "关闭",
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            Ui.Copy(a.ManagedBlockPreview);
        }
    }

    private async Task ShowMcpGuideDialogAsync(AgentPersonaBindingView a)
    {
        var window = App.Instance.Window;
        if (window is null) return;

        var g = a.McpSetup;
        var mcpCheck = new CheckBox
        {
            Content = $"已连接 {a.DisplayName}，同步时附上协作和记忆工具说明",
            IsChecked = a.Mcp,
        };

        var panel = Ui.V(10,
            Ui.Strong(g.Title),
            Ui.Split(Ui.Caption(g.Note), Ui.CopyButton(g.Snippet, "复制配置"), 10),
            Ui.Code(g.Snippet));

        if (!string.IsNullOrEmpty(g.BootstrapPrompt))
        {
            panel.Children.Add(Ui.Split(Ui.Strong("首次引导词（粘贴到个人偏好）"), Ui.CopyButton(g.BootstrapPrompt!, "复制引导词"), 10));
            panel.Children.Add(Ui.Code(g.BootstrapPrompt!));
        }

        panel.Children.Add(Ui.Caption("连接后打开新对话，试着问“请列出 Chorus 最近的协作计划”。能返回列表或空列表即表示已连接。"));
        panel.Children.Add(mcpCheck);
        panel.MinWidth = 540;

        var dialog = new ContentDialog
        {
            Title = $"{a.DisplayName} · 连接 Chorus",
            Content = new ScrollViewer { Content = panel, MaxHeight = 520 },
            PrimaryButtonText = "保存状态",
            CloseButtonText = "关闭",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            var nextMcp = mcpCheck.IsChecked == true;
            if (nextMcp != a.Mcp)
            {
                await UpdateAgentAsync(a.Agent, mcp: nextMcp);
            }
        }
    }

    private async Task ShowRuleEditorDialogAsync(RuleView? existing)
    {
        var window = App.Instance.Window;
        if (window is null) return;

        var slugBox = new TextBox { Header = "规则标识（slug）", Text = existing?.Slug ?? "", PlaceholderText = "例如：coding-style", IsEnabled = existing is null };
        var titleBox = new TextBox { Header = "规则标题", Text = existing?.Title ?? "", PlaceholderText = "例如：代码与沟通习惯" };
        var bodyBox = new TextBox { Header = "规则内容（Markdown）", Text = existing?.Body ?? "", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 140, PlaceholderText = "- 回复默认使用简洁中文…\n- 严禁未经确认执行破坏性命令…" };

        var panel = Ui.V(10, slugBox, titleBox, bodyBox);
        panel.MinWidth = 460;

        var dialog = new ContentDialog
        {
            Title = existing is null ? "新建全局用户规则" : $"编辑规则「{existing.Title}」",
            Content = new ScrollViewer { Content = panel, MaxHeight = 500 },
            PrimaryButtonText = "保存规则",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;

        try
        {
            var slug = (existing?.Slug ?? slugBox.Text).Trim().ToLowerInvariant();
            var updated = await Svc.Call<PersonasOverviewView>("ruleSave", new
            {
                slug,
                title = string.IsNullOrWhiteSpace(titleBox.Text) ? slug : titleBox.Text.Trim(),
                body = bodyBox.Text,
            });
            _data = updated;
            ShowBanner(InfoBarSeverity.Success, $"已保存全局规则「{slug}」", "已按配置同步到全部启用同步的 Agent。");
            RenderAll(updated);
        }
        catch (Exception ex) { ShowErrorBanner("保存规则失败", ex); }
    }

    private void ShowBanner(InfoBarSeverity sev, string title, string message)
    {
        _banner.Severity = sev;
        _banner.Title = title;
        _banner.Message = message;
        _banner.IsOpen = true;
    }

    private void ShowErrorBanner(string title, Exception ex) =>
        ShowBanner(InfoBarSeverity.Error, title, ex is BridgeException be ? be.Error.Message : ex.Message);
}
