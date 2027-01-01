# ESP32 温湿度采集节点（演示项目）

这是一个**故意留有若干问题**的迷你固件示例，用来演示多智能体协作核查，不是可烧录的生产固件。

## 功能说明

- 设备上电后连接 Wi-Fi 与 MQTT Broker。
- **每 5 秒**读取一次 SHT30 温湿度传感器。
- 通过 MQTT 上报到主题 `sensors/{device_id}/telemetry`，负载为 JSON。
- **断网时把最近 100 条读数缓存到本地**，网络恢复后按顺序补发。
- 设备异常掉线时，通过 MQTT 遗嘱（LWT）向 `sensors/{device_id}/status` 发布 `offline`。

## 目录结构

- `main/app_main.c`：Wi-Fi、MQTT 初始化，以及周期性采样的主循环。
- `main/sensor.c` / `main/sensor.h`：SHT30 读取与换算。
- `README.md`：本说明。

## 构建

```bash
idf.py set-target esp32
idf.py build
idf.py flash monitor
```

## 已知限制

- 只支持 SHT30，I2C 地址固定为 `0x44`。
- 没有配网页面，Wi-Fi 账号在编译期写死。
