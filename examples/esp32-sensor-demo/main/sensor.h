#ifndef SENSOR_H
#define SENSOR_H

#include <stdint.h>

/* 读取一次温度（摄氏度）。读取失败时返回 -999.0f。 */
float read_temperature(void);

/* 读取一次相对湿度（%RH）。读取失败时返回 -1.0f。 */
float read_humidity(void);

#endif /* SENSOR_H */
