/* 站点配置 —— 数据源开关 / 站点域名 / 云服务（可选）
 *
 * 一、数据源
 *   APP_CONFIG.data.source 决定「读文章这类数据」从哪里来：
 *     'local' —— 默认。读 assets/data/*.json，随仓库发布，断网也能看文章。
 *                 这是 WorkBuddy 卸载后的主路径，不依赖任何外部服务。
 *     'cloud' —— 走 WorkBuddy 云数据库（需要 index.html 里加载云 SDK）。
 *                 仅在还想用云端后台写文章时才切回来：云端那份服务绑在
 *                 已卸载的 WorkBuddy 应用上，不建议长期依赖。
 *   无论选哪个，**写操作（发文 / 评论 / 登录 / 上传）都走云端** ——
 *   JSON 文件给不了权限与账号。
 *
 * 二、域名
 *   siteUrl 是静态快照页 a/<id>/ 的 canonical 基地址，也决定 llms/sitemap/feed
 *   里的绝对链接。换发布渠道只改这一处 + scripts/tools/gen-static.mjs 的 BASE。
 */
(function () {
  'use strict';

  window.APP_CONFIG = {
    /* 'local'（默认，推荐）或 'cloud' */
    data: {
      source: 'local',
      /* 本地数据文件所在目录，相对站点根。子路径部署（GitHub Pages 项目页）也适用 */
      dir: 'assets/data',
    },

    /* 线上 canonical 域名：静态快照页 /a/<id>/ 挂在这个域名下
       当前发布渠道为 GitHub Pages 项目页，所以带 /ai-alchemy-lab/ 子路径 */
    siteUrl: 'https://2426333436lwq.github.io/ai-alchemy-lab',

    /* WorkBuddy 云服务（可选）。留空则完全不初始化云端。
       留着是为了「文章仍在云端、暂时还要用云端后台发文」时能一键切回。 */
    cloud: {
      enabled: false,
      endpoint: 'https://ai-alchemy-lab.app.workbuddy.host',
      publishableKey: 'wbpk_UOlK6bLIFDoZh70B0kWCBS_MkGhWxhQfBaMJ3ROdhgh6Z1ce3dJHM87',
    },
  };

  const cfg = window.APP_CONFIG;

  /* 云端默认关闭：不在本地模式里白白初始化一个连不上的客户端 */
  if (!cfg.cloud.enabled) {
    window.cloud = null;
    return;
  }

  if (typeof WorkBuddyCloud === 'undefined') {
    window.cloud = null;
    window.CLOUD_SDK_MISSING = true;
    return;
  }

  window.cloud = WorkBuddyCloud.createWorkBuddyCloud({
    endpoint: cfg.cloud.endpoint,
    publishableKey: cfg.cloud.publishableKey,
  });
})();
