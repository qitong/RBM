# 合成交互试用的入口、安装和回滚

这份说明只准备以后的试用。现在没有部署，没有试用 URL，也没有在 ymadmin 或 spark-e420 上执行。候选端口是参数 `8611`。GitHub Pages 仍是原来的公开静态演示，不要求登录，也不是这次 GPU 试用。

试用进程名和 compose 项目名都是 `rbm-synthetic-trial`。这个名字不使用 emulatrx 或 gigatime。

## 鉴权覆盖

`python -m src.trial` 是单独的试用进程。仓库里原来的 `src.api.main:app` 保持原样，本机演示和 Pages 检查仍走那条无登录接口。

试用进程默认绑定 `127.0.0.1`。口令只从环境变量 `RBM_TRIAL_PASSWORD` 读取，不设命令行参数，不写入仓库、发布标记、启动脚本或日志。口令缺失、空白、未提供凭据、空凭据或口令错误都返回 401。非回环地址，包括 `0.0.0.0` 和 `::`，在没有这个口令时拒绝启动，并且不会打开套接字。

已登录的入口是 `/trial`。它打开一条已经存在的合成记录 `RSK-KRI-101`（研究 `SYN-STUDY-001`，中心 `SYN-SITE-101`）。页面写明：数据是 SYN-* 合成，点击只读展示，不写研究级 QTL，不合并 CtQ 与 RBQM 两套阈值，不声称临床或监管最优。

## 干净安装

在空目录，或已经装着同一 SHA 的这次发布上执行。目录非空且不是这次发布时失败退出。`8600`、`8602` 和 `--port` 任一被占用时失败退出，不停止现有进程。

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

按先前的完整 SHA 切回上一份发布，并只重启 `rbm-synthetic-trial`。端口被其他进程占用，或 pid 文件不是这个试用进程时，命令失败退出，不向那个进程发信号。

```bash
python3 scripts/rbm_trial_release.py rollback \
  --dest /var/lib/rbm-synthetic-trial \
  --sha <上一份发布的40位小写完整SHA> \
  --port 8611
```

回滚同样不会部署到 ymadmin。合并和实际上线要等启曈亲审；合并后的 smoke 和尾网验证都还没有做。
