# 前端图标规范

本文说明工程工作台如何选用和加载界面图标，以及如何为图标按钮提供可访问名称。执行图的节点、端口和连线属于图形内容，不属于界面图标；画布交互与布局见[工作台布局与交互](../guides/workbench.md)。组件分层与图标在按钮内的尺寸约定见[界面体系](../guides/ui-system.md)。

## 1. 图标来源与传递方式

界面图标统一从 [Lucide React](https://lucide.dev/guide/packages/lucide-react) 显式导入组件，按组件对象作为子元素或 `icon` 属性传递，例如 `<Trash2Icon />` 或 `icon={Trash2Icon}`。不使用手绘 SVG、CSS 图形、文本符号或按名称查表的运行时图标包装。

独立显示的图标使用 `size-*` 设置尺寸并设置 `aria-hidden="true"`，颜色继承父元素；图标在 `Button`、`MenuItem`、`Alert` 等组件内由组件样式控制尺寸，调用处不写 `size-4` 等尺寸类。品牌标记由图标与语义令牌组合，不作为可点击的操作图标。

旧的图标名称查表包装与 Bootstrap Icons 依赖已从客户端移除；界面源码、样式和构建产物都不再引用 `bootstrap-icons` 或 `bi-*` 类。图标字体、SVG 雪碧图与运行时名称到组件的映射都不属于本项目的前端方案。

## 2. 按钮的可访问名称

图标默认设置 `aria-hidden="true"`，不参与按钮名称的计算。带文字的按钮由可见文字说明操作；纯图标按钮在按钮元素上用中文 `aria-label` 描述操作，而不是描述图标形状。按钮内的图标使用 `data-icon="inline-start"` 或 `data-icon="inline-end"`，不额外添加外边距或尺寸类。

```tsx
<Button type="button" aria-label="放大" onClick={handleZoomIn}>
  <ZoomInIcon data-icon="inline-start" />
</Button>
```

忙碌按钮由 `Spinner`、`data-icon` 与 `disabled` 组合，`Spinner` 由组件提供状态语义，不额外新增 `isLoading` 属性。

## 3. 加载与排障

图标随应用构建由同源加载，不访问外部 CDN，也不依赖图标字体。如果图标缺失，先核对导入的 Lucide 组件名与调用处是否被 CSS 隐藏；组件内图标尺寸异常时检查是否在调用处添加了与组件冲突的尺寸类或覆盖了 `data-icon`。
