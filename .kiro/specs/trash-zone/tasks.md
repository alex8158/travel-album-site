# 实施计划：待删除区改进（trash-zone）

- [x] 1. 人工恢复保护（第 56 轮，分支 `feat/user-keeps`，基于 `31f18c0`，未推送、未部署，待用户验收）
  - [x] 1.1 新表 `media_user_keeps` 和 `services/userKeeps.ts`
    - _Requirements: 1.1, 1.14_
  - [x] 1.2 恢复写保护，手动删除取消保护，`DELETE /api/media/:id/keep`，相册 `userKept`
    - _Requirements: 1.1, 1.2, 1.3, 1.8, 1.9, 1.10, 1.11_
  - [x] 1.3 W1–W16 处理逻辑层和数据库层保护
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 1.13_
  - [x] 1.4 前端标识、取消入口、提示
    - _Requirements: 1.12_
  - [x] 1.5 测试和变异测试（证据 `round56-user-keeps/`）
    - _Requirements: 1.1–1.14_
- [ ] 2. 去重对应关系（`media_trash_links`）：在 1 验收之后进行
- [ ] 3. 筛选和批量恢复
- [ ] 4. 大图对比
