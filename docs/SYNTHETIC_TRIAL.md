# 合成交互试用的入口、安装和回滚

这份说明只准备以后的试用。现在没有部署，没有试用 URL，也没有在 ymadmin 或 spark-e420 上执行。候选端口是参数 `8611`。GitHub Pages 仍是原来的公开静态演示，不要求登录，也不是这次 GPU 试用。

试用进程名和 compose 项目名都是 `rbm-synthetic-trial`。这个名字不使用 emulatrx 或 gigatime。

## 鉴权覆盖

`python -m src.trial` 是试用进程。`uvicorn src.api.main:app` 始终只在回环地址上作为无登录的本地演示。这个旧入口即使设置了 `RBM_TRIAL_PASSWORD`，也拒绝监听 `0.0.0.0`、`::` 和其他非回环地址，`--reload` 和多个 worker 都在打开套接字之前拒绝启动。没有口令时，试用进程同样拒绝这些地址并且不会打开套接字。若请求实际落在旧入口的非回环套接字上，它不进入原来的写 API，而走试用进程同一套鉴权和只读白名单。GitHub Pages 仍是公开静态演示，不要求登录，也不是这次 GPU 试用。

试用进程默认绑定 `127.0.0.1`。口令只从环境变量 `RBM_TRIAL_PASSWORD` 读取，不设命令行参数，不写入仓库、发布标记、启动脚本或日志。口令缺失、空白、未提供凭据、空凭据或口令错误都返回 401。

已登录的入口只读打开 `/trial` 和合成记录 `GET /api/rbqm/risks/RSK-KRI-101`（研究 `SYN-STUDY-001`，中心 `SYN-SITE-101`）。写方法，包括 `POST /api/rbqm/thresholds` 以及 CtQ 的创建、批准、拒绝和回滚，都会被拒绝，不会转发到原来的 API。页面写明：数据是 SYN-* 合成，点击只读展示，不写研究级 QTL，不合并 CtQ 与 RBQM 两套阈值，不声称临床或监管最优。

## 干净安装

在空目录，或已经装着同一 SHA 的这次发布上执行。这次发布必须是该 SHA 的 Git checkout。核对按该提交的文件清单直接比较工作树内容，不看会被 `assume-unchanged` 跳过的索引状态。`bin/rbm-synthetic-trial` 必须仍是安装时写入的脚本，并且当前用户能够执行它。所有者没有执行权限时失败，即使其他类别仍有执行位。内容或权限不符时失败退出，不改权限、不覆盖它。试用入口文件删掉或改掉也算偏离。只有标记文件不算。目录非空且不是这次发布时失败退出。`8600` 上已有的 GigaTIME 可以继续占用该端口，不能要求它空闲。安装和回滚前后只读核对 8600 的发布指纹和 `/healthz`，两者必须不变，并且不终止、不重启、不改动该进程；值为 null 的项只有在端口号是数字时才算未发布并跳过，多一个已发布地址或端口就失败，不是 TCP 的已发布项也同样失败，空 HostIp 只在宿主侧恰好是 `0.0.0.0:8600` 和 `[::]:8600` 且这两个监听都在时等于这组双栈，写明的 `0.0.0.0` 或 `::` 只等于该地址，交给后续核对的绑定是展开后的这两个地址，`/healthz` 仍单独看 HTTP 状态。看不清 `8600` 上是谁时失败退出，没有 sudo 因而看不清进程时不得把它当成已确认的 GigaTIME。未知进程占着 `8600` 时也失败退出，不向它发信号。`8602` 上已有的监听不让目标端口为 `8611` 的安装或回滚失败，也不向那个进程发信号。安装和回滚的目标端口只能是 `8611`。`8600`、`8602` 以及其他端口在入口就被拒绝，拒绝发生在启动试用进程之前。命令行里出现 gigatime 字样不够，必须读到 GigaTIME 可执行文件本身；读不到可执行路径时不算已确认。`/healthz` 必须是 200，持续 500 不算健康。`lsof`、`/proc` 或 bind 探测的空结果不能把 `8611` 当成空闲。单独的 `ss -tanp` 不能证明 `8611` 空闲；空闲要同时有已执行的 bound-inactive 查询，以及一次成功且随即释放的独占 bind。ss 不认识 bound-inactive 时，替代证据是成功的监听查询加上一次成功且随即释放的独占 bind。拒绝 `-B` 不是空的 bound-inactive 结果。在此之外，8600 上已确认且前后不变的 GigaTIME 仍允许安装和回滚继续。看不清 `8602` 是否在监听时失败退出且不发信号。`--port` 已被占用时仍然失败退出，包括已经 bind、但还没有 listen 的套接字。无 sudo 的 `lsof` 看不到另一用户已经 bind、尚未 listen 的套接字，或 `/proc` 没有列出它、再次 bind 仍能成功时，不得把 `8611` 当成空闲。看不清 `--port` 是否空闲时也失败退出。这种失败不向任何进程发信号。

```bash
python3 scripts/rbm_trial_release.py install \
  --repo git@github.com:qitong/RBM.git \
  --sha <40位小写完整SHA> \
  --dest /var/lib/rbm-synthetic-trial \
  --port 8611
```

安装只检出该 SHA，并写入 `bin/rbm-synthetic-trial`。启动前在目标机的环境里提供口令，不要把口令写进命令行：

```bash
export RBM_TRIAL_PASSWORD
export RBM_TRIAL_PORT=8611
export RBM_TRIAL_HOST=127.0.0.1
/var/lib/rbm-synthetic-trial/bin/rbm-synthetic-trial
```

非回环地址必须同时带上未入库的口令，否则进程拒绝启动。

## 回滚

按先前的完整 SHA 切回上一份发布，并只重启 `rbm-synthetic-trial`。回滚前后 `8600` 的监听指纹和 `/healthz` 必须相同。看不清该进程、或它不是现有 GigaTIME 时失败退出，不向它发信号。`8602` 不得被启动，也不得被发信号。`--port` 被其他进程占用，看不清 `--port` 是否空闲，或无法同时确认可执行文件、启动参数和工作目录就是这个试用进程时，命令失败退出，不向任何进程发信号。命令行里只是出现进程名和目录，例如有人在跟踪这个目录下的日志，不会被当成试用进程。

```bash
python3 scripts/rbm_trial_release.py rollback \
  --dest /var/lib/rbm-synthetic-trial \
  --sha <上一份发布的40位小写完整SHA> \
  --port 8611
```

回滚同样不会部署到 ymadmin。合并和实际上线要等启曈亲审；合并后的 smoke 和尾网验证都还没有做。
