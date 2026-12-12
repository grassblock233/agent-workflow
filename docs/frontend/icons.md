# 前端图标规范

本文说明统一任务工作区如何选用和加载界面图标，以及如何为图标按钮提供可访问名称。执行图的节点、端口和连线属于图形内容，不属于界面图标；画布交互与布局见[前端 API 接入与排障](api-integration.md)。

## 1. 图标来源与组件

界面图标统一通过共享组件 [`Icon`](../../src/client/shared/components/Icon.tsx) 使用 Bootstrap Icons，不使用手绘 SVG、CSS 图形或文本符号代替图标。

`name` 使用不带 `bi-` 前缀的图标名，可在 [Bootstrap Icons 官方目录](https://icons.getbootstrap.com/) 中按用途检索。新增名称须在项目安装的 `bootstrap-icons` 版本中可用，并列入组件的 `IconName` 类型。`size` 以像素为单位，默认值为 `20`，颜色继承自父元素。

## 2. 按钮的可访问名称

`Icon` 设置了 `aria-hidden="true"`，不参与按钮名称的计算。带文字的按钮由可见文字说明操作；纯图标按钮在按钮元素上用中文 `aria-label` 描述操作，而不是描述图标形状。

```tsx
<button type="button" aria-label="放大" onClick={handleZoomIn}>
    <Icon name="plus-lg" size={15}/>
</button>
```

## 3. 字体加载与排障

[前端入口](../../src/client/app/main.tsx)仅引入 `bootstrap-icons/font/bootstrap-icons.css`，不引入 Bootstrap 组件样式或脚本。Vite 将图标字体随应用构建，浏览器从同源加载，无需访问外部 CDN。

如果只有个别图标缺失，核对渲染出的 `bi-` 类名与已安装版本的样式定义。如果所有图标都空白或显示为方框，检查图标样式是否生效，以及浏览器网络面板中的字体请求是否成功返回字体文件。
