# Changelog

Release notes from before this changelog was generated (up to v0.0.39) are in [changelog/HISTORY.md](changelog/HISTORY.md).

## [0.15.0](https://github.com/xtr-dev/payload-automation/compare/v0.14.1...v0.15.0) - 2026-12-27

### Breaking
- drop internal type exports and template leftovers ([#154](https://github.com/xtr-dev/payload-automation/issues/154)) ([6a16684](https://github.com/xtr-dev/payload-automation/commit/6a166848b6cef20a899a800dcc6b0f0541b46511))

## [0.14.1](https://github.com/xtr-dev/payload-automation/compare/v0.14.0...v0.14.1) - 2026-12-19

### Fixes
- make debug: true lower the plugin logger to info ([#149](https://github.com/xtr-dev/payload-automation/issues/149)) ([2005395](https://github.com/xtr-dev/payload-automation/commit/20053953145873568ead64750ed9d3fff39f9309))

### Other
- fix examples found in the docs review ([#152](https://github.com/xtr-dev/payload-automation/issues/152)) ([8a8c008](https://github.com/xtr-dev/payload-automation/commit/8a8c00876ca8e8ecd951b0c09813175e7fe9142b))
- apply the documentation style ([#151](https://github.com/xtr-dev/payload-automation/issues/151)) ([862f8dc](https://github.com/xtr-dev/payload-automation/commit/862f8dc44436b3113dbdfa60ac1a04dd030be077))
- link the shared documentation style rule ([#150](https://github.com/xtr-dev/payload-automation/issues/150)) ([54e62ae](https://github.com/xtr-dev/payload-automation/commit/54e62ae420616ab99a7429ea2317ba6d10a54596))

## [0.14.0](https://github.com/xtr-dev/payload-automation/compare/v0.13.0...v0.14.0) - 2026-12-18

### Features
- read cron schedules with croner 11 ([#145](https://github.com/xtr-dev/payload-automation/issues/145)) ([8d005b0](https://github.com/xtr-dev/payload-automation/commit/8d005b095f32cb8acffa0ffd097f1303b23ccbb4))

### Fixes
- usage-count writes no longer roll back a workflow save; counts drop on delete and removal ([#148](https://github.com/xtr-dev/payload-automation/issues/148)) ([feb9593](https://github.com/xtr-dev/payload-automation/commit/feb95931a578a3eb1e458a281d20786e57abc324))
- config-time logger honours fatal and unknown levels ([#147](https://github.com/xtr-dev/payload-automation/issues/147)) ([caf23dd](https://github.com/xtr-dev/payload-automation/commit/caf23dd6d30c555cf2f68da1629cbd7ba1d1bdff))

### Other
- package description, engines.pnpm, lint ignores, payload-tx ^0.3.0 ([#146](https://github.com/xtr-dev/payload-automation/issues/146)) ([3a0511d](https://github.com/xtr-dev/payload-automation/commit/3a0511def1c94278ba7186fe38a64e916bc83dcd))
- **deps-dev:** Bump mongodb-memory-server from 10.1.4 to 12.0.0 ([#137](https://github.com/xtr-dev/payload-automation/issues/137)) ([dbff303](https://github.com/xtr-dev/payload-automation/commit/dbff3033394e76d12c4d5c1fe65fba703e5954cc))
- **deps-dev:** Bump cross-env from 7.0.3 to 10.1.0 ([#135](https://github.com/xtr-dev/payload-automation/issues/135)) ([79eac3a](https://github.com/xtr-dev/payload-automation/commit/79eac3aee0a80980f1c4206ef17d8cc52e04aa66))
- pin the upgrade test to the v1 tag of the shared workflows ([#144](https://github.com/xtr-dev/payload-automation/issues/144)) ([1e22a97](https://github.com/xtr-dev/payload-automation/commit/1e22a979145f2cb14e5dcf91486e3a96d3188042))
- run the shared upgrade test ([#143](https://github.com/xtr-dev/payload-automation/issues/143)) ([f417761](https://github.com/xtr-dev/payload-automation/commit/f4177612e85db6ae30676b9606c7d69506cbaea4))
- **deps-dev:** force mongodb 7.10.0 and bson 7.3.4 in the dev tree ([#142](https://github.com/xtr-dev/payload-automation/issues/142)) ([3afd51d](https://github.com/xtr-dev/payload-automation/commit/3afd51d9055206b17f66e2ab7324a8b2f8510e24))
- plainer wording in a few sentences ([#141](https://github.com/xtr-dev/payload-automation/issues/141)) ([7bb1499](https://github.com/xtr-dev/payload-automation/commit/7bb149973904d016da80483fdb6b661a0c0875ce))
- plainer wording, shorter paragraphs, no contractions ([#140](https://github.com/xtr-dev/payload-automation/issues/140)) ([d478a39](https://github.com/xtr-dev/payload-automation/commit/d478a3900a49043c8daa6cc60070a9ceeab4a202))
- link the Kiln live demo ([#139](https://github.com/xtr-dev/payload-automation/issues/139)) ([1a5f69c](https://github.com/xtr-dev/payload-automation/commit/1a5f69ca1e1490f09859871bc07da8a31af83385))

## [0.13.0](https://github.com/xtr-dev/payload-automation/compare/v0.12.0...v0.13.0) - 2026-12-14

### Breaking
- require Node.js ^22.23.5, ^24.22.3 or >=26.13.1 ([#133](https://github.com/xtr-dev/payload-automation/issues/133)) ([dc693b6](https://github.com/xtr-dev/payload-automation/commit/dc693b67117ff618011536a5b17cbfc66ea6e88a))
- a duplicated workflow gets its own steps and triggers and starts disabled ([#122](https://github.com/xtr-dev/payload-automation/issues/122)) ([8f64930](https://github.com/xtr-dev/payload-automation/commit/8f64930e0e6484ce051b10bee062fb18f5a48de0))
- a duplicated workflow no longer copies system, the author or the read-only flag ([#119](https://github.com/xtr-dev/payload-automation/issues/119)) ([d5543d3](https://github.com/xtr-dev/payload-automation/commit/d5543d336d4098b4fa42d31783968b07f5d8c136))

### Fixes
- **deps:** require jsonata 2.2.1, the first version without the known advisories ([#132](https://github.com/xtr-dev/payload-automation/issues/132)) ([d239259](https://github.com/xtr-dev/payload-automation/commit/d2392599367ac28323415669eb59f7785feda4f2))
- draw $uuid() and the suffix of a duplicate from the system's random source ([#131](https://github.com/xtr-dev/payload-automation/issues/131)) ([57fa222](https://github.com/xtr-dev/payload-automation/commit/57fa2223838affc0d82fa9e61ff833dbc46d3677))
- enable the Webhook Secret input and answer trigger and step validation failures with 400 ([#118](https://github.com/xtr-dev/payload-automation/issues/118)) ([3da903f](https://github.com/xtr-dev/payload-automation/commit/3da903f8365324750be8f1dd91a875d84b70996d))

### Other
- name the 0.13.0 section in the upgrade guide ([#138](https://github.com/xtr-dev/payload-automation/issues/138)) ([f0ef09a](https://github.com/xtr-dev/payload-automation/commit/f0ef09a84ed12991574b4536e3272c0e5868d37d))
- **deps-dev:** Bump vitest from 4.1.12 to 5.1.2 ([#127](https://github.com/xtr-dev/payload-automation/issues/127)) ([1bd7bde](https://github.com/xtr-dev/payload-automation/commit/1bd7bde8e2adb9a62cdd49ef5f2b93f51c2fa8bb))
- **deps-dev:** Bump the development group across 1 directory with 7 updates ([#134](https://github.com/xtr-dev/payload-automation/issues/134)) ([55849eb](https://github.com/xtr-dev/payload-automation/commit/55849eb5d3f34a357102ff1d7c8a572a253c97be))
- **deps:** Bump the actions group with 3 updates ([#124](https://github.com/xtr-dev/payload-automation/issues/124)) ([820e9c9](https://github.com/xtr-dev/payload-automation/commit/820e9c90a74eba2cd5241de14f69f58cf3ba5be8))
- **deps:** clear the open Dependabot alerts on development dependencies ([#130](https://github.com/xtr-dev/payload-automation/issues/130)) ([c0ad495](https://github.com/xtr-dev/payload-automation/commit/c0ad4954096da197b983938b5f32540c7294accc))
- limit the PR workflow's token permissions and add a Dependabot configuration ([#123](https://github.com/xtr-dev/payload-automation/issues/123)) ([331282a](https://github.com/xtr-dev/payload-automation/commit/331282a271f9079e12faf89a4ee979756e5cca62))
- upgrade vitest to 4 so a slow CI run no longer fails on a worker RPC timeout ([#116](https://github.com/xtr-dev/payload-automation/issues/116)) ([3933e13](https://github.com/xtr-dev/payload-automation/commit/3933e130f75a1b9f69e595bf0a3d6bf6e4df8f22))
- a dependent step with its own condition still runs after its dependency failed ([#117](https://github.com/xtr-dev/payload-automation/issues/117)) ([8935da3](https://github.com/xtr-dev/payload-automation/commit/8935da3badd3ba1842aad683707eecd67392de01))

## [0.12.0](https://github.com/xtr-dev/payload-automation/compare/v0.11.0...v0.12.0) - 2026-12-13

### Breaking
- remove the empty ./rsc, ./views and ./fields entry points ([#114](https://github.com/xtr-dev/payload-automation/issues/114)) ([89e92d3](https://github.com/xtr-dev/payload-automation/commit/89e92d3ea5d9ca475ef7767a64d1b498b1c8c037))

### Other
- name the 0.12.0 section in the upgrade guide ([#115](https://github.com/xtr-dev/payload-automation/issues/115)) ([9ca6dd9](https://github.com/xtr-dev/payload-automation/commit/9ca6dd90b3d91e0abce3b35725d740113ea1fac7))
- set the package author to xtr.dev ([#113](https://github.com/xtr-dev/payload-automation/issues/113)) ([603c30c](https://github.com/xtr-dev/payload-automation/commit/603c30c1b428c52792bf429e461056147bd85005))
- add knip, drop unused code and dependencies, untrack local files ([#112](https://github.com/xtr-dev/payload-automation/issues/112)) ([5e25fe0](https://github.com/xtr-dev/payload-automation/commit/5e25fe0b256928c989c5eff02c63d7f1a46ca09d))

## [0.11.0](https://github.com/xtr-dev/payload-automation/compare/v0.10.0...v0.11.0) - 2026-12-12

### Features
- add $id() for relationship values and accept them as the id of document steps ([#110](https://github.com/xtr-dev/payload-automation/issues/110)) ([4d6f77e](https://github.com/xtr-dev/payload-automation/commit/4d6f77ec01e68555a0d439053d51e5eb3587b84e))

### Other
- name the 0.11.0 section in the upgrade guide ([#111](https://github.com/xtr-dev/payload-automation/issues/111)) ([ada3256](https://github.com/xtr-dev/payload-automation/commit/ada32563763b73541d33429b67d86db92705a295))
- correct three README claims and introduce terms at first use ([#109](https://github.com/xtr-dev/payload-automation/issues/109)) ([05909d7](https://github.com/xtr-dev/payload-automation/commit/05909d75153a72412ef4b403c684d5f9dce81406))

## [0.10.0](https://github.com/xtr-dev/payload-automation/compare/v0.9.0...v0.10.0) - 2026-12-12

### Breaking
- keep workflows from starting themselves and limit chains of workflows ([#107](https://github.com/xtr-dev/payload-automation/issues/107)) ([e02f3dc](https://github.com/xtr-dev/payload-automation/commit/e02f3dcc3753de695449903f4b7ea38905ad512d))
- refuse deleting a trigger or step that a workflow still uses ([#105](https://github.com/xtr-dev/payload-automation/issues/105)) ([468e64e](https://github.com/xtr-dev/payload-automation/commit/468e64e5611c9d2f66e85d28846eae0b97362ead))
- return an empty runId when a workflow fails before its run exists ([#104](https://github.com/xtr-dev/payload-automation/issues/104)) ([97b990c](https://github.com/xtr-dev/payload-automation/commit/97b990c1f1ae72db217b002f807d2449fb458112))
- run only published workflows ([#103](https://github.com/xtr-dev/payload-automation/issues/103)) ([c89a0b4](https://github.com/xtr-dev/payload-automation/commit/c89a0b4c7760204ba458af78a453a3e7803e1e8c))
- fail a step whose input expression fails, and evaluate a manual trigger's condition ([#102](https://github.com/xtr-dev/payload-automation/issues/102)) ([433fc94](https://github.com/xtr-dev/payload-automation/commit/433fc94b3d7f7c3ad943518c274dfc19f2d1d5d3))

### Features
- add cancelWorkflowRun ([#106](https://github.com/xtr-dev/payload-automation/issues/106)) ([fc791c0](https://github.com/xtr-dev/payload-automation/commit/fc791c0f5333495119347574bbc094adba74525c))

### Fixes
- honour PAYLOAD_AUTOMATION_LOG_LEVEL, publish seeded workflows, and store step-name context entries ([#101](https://github.com/xtr-dev/payload-automation/issues/101)) ([ee2acdf](https://github.com/xtr-dev/payload-automation/commit/ee2acdfbc63e54213426cbf08914faa453237bf1))

### Other
- name the 0.10.0 section in UPGRADING ([#108](https://github.com/xtr-dev/payload-automation/issues/108)) ([1148dba](https://github.com/xtr-dev/payload-automation/commit/1148dbab473bc1320d797dcca03f764a1d462da8))
- link the docs badge to plugins.xtr.dev ([#100](https://github.com/xtr-dev/payload-automation/issues/100)) ([9e180bc](https://github.com/xtr-dev/payload-automation/commit/9e180bc0c0364bf3cc68e76e636f6521db6c7729))
- add the MIT LICENSE file, copyright xtr.dev ([#99](https://github.com/xtr-dev/payload-automation/issues/99)) ([a922ba1](https://github.com/xtr-dev/payload-automation/commit/a922ba18b69017a9597e4f343804cbf5579b7a0f))
- title the README "Payload Automation" ([#98](https://github.com/xtr-dev/payload-automation/issues/98)) ([03a50d2](https://github.com/xtr-dev/payload-automation/commit/03a50d2f4aaf6572a590ece23ceb2e15de575f5c))
- README logo, badges and screenshots ([#97](https://github.com/xtr-dev/payload-automation/issues/97)) ([d160758](https://github.com/xtr-dev/payload-automation/commit/d160758ab88af8e583e30c2c7a8c1aca8eee1cc9))

## [0.9.0](https://github.com/xtr-dev/payload-automation/compare/v0.8.0...v0.9.0) - 2026-12-11

### Breaking
- HTTP step fails on 4xx/5xx, refuses internal addresses, and runs store placeholders for credentials ([#93](https://github.com/xtr-dev/payload-automation/issues/93)) ([d1390b6](https://github.com/xtr-dev/payload-automation/commit/d1390b659dd16b1e329bcaad17f7edf8964049a3))

### Features
- use @xtr-dev/payload-tx for transaction handling and warn at startup when the database has no transactions ([#90](https://github.com/xtr-dev/payload-automation/issues/90)) ([0e25fed](https://github.com/xtr-dev/payload-automation/commit/0e25fed07f70784568555639a1b960218e5be48a))

### Fixes
- register step types in any jobs config, pass authored secret-named inputs to steps, record why an HTTP step failed ([#92](https://github.com/xtr-dev/payload-automation/issues/92)) ([833c325](https://github.com/xtr-dev/payload-automation/commit/833c325a9a7c2bd5de49fd62087c70b5af618888))

### Other
- name the 0.9.0 section in the upgrade guide ([#96](https://github.com/xtr-dev/payload-automation/issues/96)) ([e235a02](https://github.com/xtr-dev/payload-automation/commit/e235a02e88b7f6d1e3d7ea5cbf4b01ec941ece6e))
- **deps:** require @xtr-dev/payload-tx ^0.2.0 ([#94](https://github.com/xtr-dev/payload-automation/issues/94)) ([68a0a89](https://github.com/xtr-dev/payload-automation/commit/68a0a89ec40d489656c9028a3e1f12febd732fa9))
- say that steps run in parallel, explain the from-code arguments, and close the other stops of the README review ([#95](https://github.com/xtr-dev/payload-automation/issues/95)) ([c2d7230](https://github.com/xtr-dev/payload-automation/commit/c2d7230622d1b95acc7b02cf6ecffc9869292970))
- rewrite the README around a working quick start, move reference detail to docs/ and UPGRADING.md ([#91](https://github.com/xtr-dev/payload-automation/issues/91)) ([86d3fde](https://github.com/xtr-dev/payload-automation/commit/86d3fde357c1e0fb40f21e38703c0a02a61573bb))

## [0.8.0](https://github.com/xtr-dev/payload-automation/compare/v0.7.1...v0.8.0) - 2026-12-11

### Breaking
- **workflows:** per-workflow runAs (trigger user, author, system) ([#86](https://github.com/xtr-dev/payload-automation/issues/86)) ([eb97e1e](https://github.com/xtr-dev/payload-automation/commit/eb97e1e528eee0e4c6cd6cd7ca9ed3cdadc1ba4f))

### Features
- **runs:** apply field rules by collection through relationships, and add allowlists (fieldPolicy) ([#84](https://github.com/xtr-dev/payload-automation/issues/84)) ([c562a9f](https://github.com/xtr-dev/payload-automation/commit/c562a9f4840c714ec1d54770ee6a7de22438a127))

### Fixes
- **steps:** give parallel steps and runs their own database transactions ([#87](https://github.com/xtr-dev/payload-automation/issues/87)) ([a4d8063](https://github.com/xtr-dev/payload-automation/commit/a4d8063ebc350d746c31e73e5f56eb77cb16c4f3))
- **runs:** keep _status under a fieldPolicy allowlist and document paths through relationships ([#85](https://github.com/xtr-dev/payload-automation/issues/85)) ([737edae](https://github.com/xtr-dev/payload-automation/commit/737edae0e38f91c3aae157957c01d2a1dfb6da9d))

### Other
- run the integration tests on a MongoDB replica set ([#89](https://github.com/xtr-dev/payload-automation/issues/89)) ([ee38978](https://github.com/xtr-dev/payload-automation/commit/ee389782151a3f669ac468dadd6fd828c2c68942))
- **steps:** make the retry-delay and workflow-timeout tests independent of database speed ([#88](https://github.com/xtr-dev/payload-automation/issues/88)) ([50708fc](https://github.com/xtr-dev/payload-automation/commit/50708fc1b1438c04120d0af2e30980d4d9f9031d))

## [0.7.1](https://github.com/xtr-dev/payload-automation/compare/v0.7.0...v0.7.1) - 2026-12-10

### Fixes
- **triggers:** start workflows triggered from code after the caller's transaction commits ([#81](https://github.com/xtr-dev/payload-automation/issues/81)) ([6b0745f](https://github.com/xtr-dev/payload-automation/commit/6b0745f9aaabee736b2fc92ab0d92005aec9c388))
- **triggers:** run hook-triggered workflows on databases without transactions ([#83](https://github.com/xtr-dev/payload-automation/issues/83)) ([3e046db](https://github.com/xtr-dev/payload-automation/commit/3e046db713d4f5d80ef8cdba0d8a824545048933))

### Other
- **steps:** make the read-document no-match query independent of the database adapter ([#82](https://github.com/xtr-dev/payload-automation/issues/82)) ([2dac3f5](https://github.com/xtr-dev/payload-automation/commit/2dac3f57c8aa52a440fb089d38bea6358bcc95e2))

## [0.7.0](https://github.com/xtr-dev/payload-automation/compare/v0.6.1...v0.7.0) - 2026-12-10

### Breaking
- **workflows:** remove the unused step position field so Postgres needs no PostGIS ([#75](https://github.com/xtr-dev/payload-automation/issues/75)) ([2e22d7b](https://github.com/xtr-dev/payload-automation/commit/2e22d7b33c4c9d616fd5db38a312c0ba52d351f1))

### Features
- **runs:** add redactFields to keep fields of the triggering document out of stored runs ([#79](https://github.com/xtr-dev/payload-automation/issues/79)) ([c800d37](https://github.com/xtr-dev/payload-automation/commit/c800d37c852d55ed128d098886a68d55e371f830))

### Fixes
- **seed:** update a changed trigger in place so run history and lastFiredAt survive ([#80](https://github.com/xtr-dev/payload-automation/issues/80)) ([5f326db](https://github.com/xtr-dev/payload-automation/commit/5f326dbfab392cf4596b567f6a09e1d995f812c9))
- **workflows:** refuse duplicate or empty step slugs when a workflow is saved ([#78](https://github.com/xtr-dev/payload-automation/issues/78)) ([c706428](https://github.com/xtr-dev/payload-automation/commit/c706428c4d8e73b6ebe1a47a15627ede0b6848d8))
- **triggers:** start hook-triggered workflows after the triggering transaction commits ([#77](https://github.com/xtr-dev/payload-automation/issues/77)) ([405bc06](https://github.com/xtr-dev/payload-automation/commit/405bc06c5e5789fb982c6206ba89a168bb0b181f))

### Other
- **runs:** make the rejected step-results assertion independent of the database adapter ([#76](https://github.com/xtr-dev/payload-automation/issues/76)) ([ca81b61](https://github.com/xtr-dev/payload-automation/commit/ca81b61d81afbc66cdad39fbdfa562ff1ad3b70c))

## [0.6.1](https://github.com/xtr-dev/payload-automation/compare/v0.6.0...v0.6.1) - 2026-11-28

### Fixes
- **seed:** reject duplicate step slugs, keep triggers across a reorder, log field errors ([#74](https://github.com/xtr-dev/payload-automation/issues/74)) ([b7c58ec](https://github.com/xtr-dev/payload-automation/commit/b7c58ecfaad21b2af74715772eec46fd36f8add6))
- **runs:** delete the step jobs of a run discarded by discardRunWhen ([#73](https://github.com/xtr-dev/payload-automation/issues/73)) ([3696c16](https://github.com/xtr-dev/payload-automation/commit/3696c16553e1ac0b7710bb6cf054511fa6d37c02))
- **executor:** end a run as failed when the write recording the failure is rejected ([#72](https://github.com/xtr-dev/payload-automation/issues/72)) ([96ebea4](https://github.com/xtr-dev/payload-automation/commit/96ebea47a549e9aa4e2aa87f72143586a44ad322))

## [0.6.0](https://github.com/xtr-dev/payload-automation/compare/v0.5.0...v0.6.0) - 2026-11-28

### Features
- **runs:** add discardRunWhen to keep idle runs out of the run history ([#71](https://github.com/xtr-dev/payload-automation/issues/71)) ([e2e9a34](https://github.com/xtr-dev/payload-automation/commit/e2e9a345306676f9df6f0b6fc6ed69ab085942ce))
- **seed:** declare retry, error handling and timeout settings in seedWorkflows ([#70](https://github.com/xtr-dev/payload-automation/issues/70)) ([d64b446](https://github.com/xtr-dev/payload-automation/commit/d64b4466e5285a88d869b15fbbb2653c724fd78e))

### Fixes
- **core:** keep step outputs when Payload is initialised from Next instrumentation.ts ([#69](https://github.com/xtr-dev/payload-automation/issues/69)) ([2c031e2](https://github.com/xtr-dev/payload-automation/commit/2c031e28e2f6eedd514d60c577d994aa77340fd4))

## [0.5.0](https://github.com/xtr-dev/payload-automation/compare/v0.4.0...v0.5.0) - 2026-11-27

### Breaking
- **steps:** return read-document query results under output.docs ([#66](https://github.com/xtr-dev/payload-automation/issues/66)) ([0e8f11b](https://github.com/xtr-dev/payload-automation/commit/0e8f11bfdfd7a70065ced1fac634d8f944ebc8f5))
- **executor:** implement step retries, errorHandling 'retry' and the workflow timeout ([#67](https://github.com/xtr-dev/payload-automation/issues/67)) ([b54bfa9](https://github.com/xtr-dev/payload-automation/commit/b54bfa9b2a36fb3c626d04b5ea03a1e463bc9d9b))
- **config:** drop the unused triggers option and make triggerCustomWorkflow manual-only ([#65](https://github.com/xtr-dev/payload-automation/issues/65)) ([b9d3561](https://github.com/xtr-dev/payload-automation/commit/b9d3561e047fb3888a7b1da4459c6ddf8bed3b75))

### Fixes
- **triggers:** refuse collection-only hooks on global hook triggers ([#64](https://github.com/xtr-dev/payload-automation/issues/64)) ([fc5a21b](https://github.com/xtr-dev/payload-automation/commit/fc5a21b01b471bf86661816c53c04018155093bf))
- **seed:** update seeded workflows in place when their code definition changes ([#28](https://github.com/xtr-dev/payload-automation/issues/28)) ([98bee68](https://github.com/xtr-dev/payload-automation/commit/98bee6897894c8811b090949c0a856368e4dbcfd))

### Other
- scheduled triggers in Next.js need cron: true; shorten the pre-release note ([#68](https://github.com/xtr-dev/payload-automation/issues/68)) ([69621e0](https://github.com/xtr-dev/payload-automation/commit/69621e030b79a3ad11c4640f3842ac52c7cae6c4))

## [0.4.0](https://github.com/xtr-dev/payload-automation/compare/v0.3.0...v0.4.0) - 2026-11-27

### Breaking
- **executor:** skip steps whose dependency failed with errorHandling continue ([#61](https://github.com/xtr-dev/payload-automation/issues/61)) ([41f0a59](https://github.com/xtr-dev/payload-automation/commit/41f0a59cd7069da706915c207b38c9c38a97e505))
- **types:** remove the unused WorkflowLoggingConfig type ([#41](https://github.com/xtr-dev/payload-automation/issues/41)) ([d91eab0](https://github.com/xtr-dev/payload-automation/commit/d91eab09925b3a6d324b759a380f05c276fe2099))

### Fixes
- **runs:** store each step result's slug ([#63](https://github.com/xtr-dev/payload-automation/issues/63)) ([0938dd8](https://github.com/xtr-dev/payload-automation/commit/0938dd87423a763c61207a1256fccb8e14572d71))
- **seed:** pass the timezone of seeded scheduled triggers through ([#62](https://github.com/xtr-dev/payload-automation/issues/62)) ([8c8312c](https://github.com/xtr-dev/payload-automation/commit/8c8312c889f5be10a642ab3faa213676379000f5))
- **triggers:** keep the live PayloadRequest out of hook trigger expressions ([#56](https://github.com/xtr-dev/payload-automation/issues/56)) ([14c08fe](https://github.com/xtr-dev/payload-automation/commit/14c08fedf030ff65c9d6b37a85a2e0e82ba2ff47))
- **executor:** key step context by slug and keep the display name as an alias ([#33](https://github.com/xtr-dev/payload-automation/issues/33)) ([311bb7f](https://github.com/xtr-dev/payload-automation/commit/311bb7f5d8db505b1ab13d09dee6d20712697050))
- **triggers:** warn on unknown trigger hook names and complete the curated hook lists ([#26](https://github.com/xtr-dev/payload-automation/issues/26)) ([fd067f7](https://github.com/xtr-dev/payload-automation/commit/fd067f7527c3793ea127a27d2e89e5a85e8d94db))
- **expressions:** clear the evaluate() timeout timer and interrupt runaway evaluation ([#19](https://github.com/xtr-dev/payload-automation/issues/19)) ([1680994](https://github.com/xtr-dev/payload-automation/commit/1680994157fc1f64f37feabc9ae4e4e98fcc3366))

### Other
- audit README and docs for accuracy and brevity ([#59](https://github.com/xtr-dev/payload-automation/issues/59)) ([94a701a](https://github.com/xtr-dev/payload-automation/commit/94a701a007d83835d5c69efddceb8d39ca6bb839))
- stop Payload generating types on every test init ([#60](https://github.com/xtr-dev/payload-automation/issues/60)) ([5c8e80b](https://github.com/xtr-dev/payload-automation/commit/5c8e80b6430fb17c57ce882484a2443cacbdff9e))
- run checks on pull requests ([#58](https://github.com/xtr-dev/payload-automation/issues/58)) ([39e66d0](https://github.com/xtr-dev/payload-automation/commit/39e66d07bed192c554cd37deef778e4d151a00c0))
- fix lint errors ([#57](https://github.com/xtr-dev/payload-automation/issues/57)) ([23e5dcf](https://github.com/xtr-dev/payload-automation/commit/23e5dcf34790b2b98f39f07fba48ae017bc670f5))
- match the README requirements to the declared payload and react peer ranges ([#42](https://github.com/xtr-dev/payload-automation/issues/42)) ([63f320e](https://github.com/xtr-dev/payload-automation/commit/63f320e231dc4701c2a4951037515e2375e2f7e7))
- cover workflow seeding and idempotent restarts ([#40](https://github.com/xtr-dev/payload-automation/issues/40)) ([9ce53d0](https://github.com/xtr-dev/payload-automation/commit/9ce53d003ea12fc6d2b96c9903cfda11d0be4527))
- write trigger conditions as bare JSONata and make the dev "Post Published" trigger match ([#39](https://github.com/xtr-dev/payload-automation/issues/39)) ([abcb4fc](https://github.com/xtr-dev/payload-automation/commit/abcb4fc545af7df1ca5e64fd309090643e9eb0db))
- remove the stale package-lock.json ([#38](https://github.com/xtr-dev/payload-automation/issues/38)) ([902d290](https://github.com/xtr-dev/payload-automation/commit/902d2906282347a27e9af170b6841a8838b6f866))
- fix the dead Next Steps links in the seeding workflows guide ([#34](https://github.com/xtr-dev/payload-automation/issues/34)) ([842bcf3](https://github.com/xtr-dev/payload-automation/commit/842bcf3dcc89390b9a47cdeb46be282f4f2dc7fc))
- stop tracking tsconfig.build.tsbuildinfo ([#55](https://github.com/xtr-dev/payload-automation/issues/55)) ([4a73752](https://github.com/xtr-dev/payload-automation/commit/4a7375281997e1f2262d2a6cf94a2fd97c14f0ff))
- replace dead JSONPath syntax in step docs and UI copy with JSONata ([#31](https://github.com/xtr-dev/payload-automation/issues/31)) ([1f304cc](https://github.com/xtr-dev/payload-automation/commit/1f304cc11fc30eec69ce8f3ff4f8d3ed80f949f2))
- keep *.test.ts and *.test-d.ts files out of the published dist ([#30](https://github.com/xtr-dev/payload-automation/issues/30)) ([ce1e6fc](https://github.com/xtr-dev/payload-automation/commit/ce1e6fc45d73fdecbff10071ab1416126de327e4))
- remove the orphaned WorkflowBuilder components and @xyflow/react ([#25](https://github.com/xtr-dev/payload-automation/issues/25)) ([8cfac99](https://github.com/xtr-dev/payload-automation/commit/8cfac99111d712a8cf86b8272202fb6ca7e09ce2))
- drop unused handlebars, node-cron and pino and declare react as a peer ([#13](https://github.com/xtr-dev/payload-automation/issues/13)) ([2798edb](https://github.com/xtr-dev/payload-automation/commit/2798edbb53f42bb97042afafea152d60555ef195))

## [0.3.0](https://github.com/xtr-dev/payload-automation/compare/v0.2.0...v0.3.0) - 2026-11-26

### Features
- **triggers:** fire scheduled (cron) triggers through Payload's job scheduler ([#54](https://github.com/xtr-dev/payload-automation/issues/54)) ([8486c0d](https://github.com/xtr-dev/payload-automation/commit/8486c0de92f5db5cb87deb7183f5811ef7899278))

## [0.2.0](https://github.com/xtr-dev/payload-automation/compare/v0.1.0...v0.2.0) - 2026-11-26

### Breaking
- **triggers:** report failed run ids from triggerWorkflowById and honour enabled ([#53](https://github.com/xtr-dev/payload-automation/issues/53)) ([7eae958](https://github.com/xtr-dev/payload-automation/commit/7eae9581301562924b399a2bb2bcd9ff0a3d3fc3))

### Fixes
- **executor:** capture step outputs when Payload deletes completed jobs ([#52](https://github.com/xtr-dev/payload-automation/issues/52)) ([454ba26](https://github.com/xtr-dev/payload-automation/commit/454ba2603c39d85db799b13ab7b40353daa6fedb))

## [0.1.0] - 2026-11-25

### Breaking
- **types:** re-export the runtime trigger and execution types from the main entry ([#35](https://github.com/xtr-dev/payload-automation/issues/35)) ([5f79d29](https://github.com/xtr-dev/payload-automation/commit/5f79d29624aae3b5381ec986dbbf0a664186b3fa))

### Features
- **triggers:** serve webhook triggers through an authenticated endpoint ([#15](https://github.com/xtr-dev/payload-automation/issues/15)) ([08c6f3f](https://github.com/xtr-dev/payload-automation/commit/08c6f3f1255391adf2d604921101b7a290e4bcba))

### Fixes
- **access:** restrict automation collections to users who can access /admin ([#24](https://github.com/xtr-dev/payload-automation/issues/24)) ([53cf369](https://github.com/xtr-dev/payload-automation/commit/53cf36920473cbe9da4e4205031fc3d8b732f675))
- **triggers:** keep the live PayloadRequest out of the JSONata trigger context ([#14](https://github.com/xtr-dev/payload-automation/issues/14)) ([2fe4e90](https://github.com/xtr-dev/payload-automation/commit/2fe4e905e27f0c60b3f229ebb2642a8bd70ff232))

### Other
- release through the shared workflow with xtr-dev/changelog ([#51](https://github.com/xtr-dev/payload-automation/issues/51)) ([3555cf1](https://github.com/xtr-dev/payload-automation/commit/3555cf146c09c9a3654bcade5e087998a70c8ded))
