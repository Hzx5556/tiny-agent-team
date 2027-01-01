#include "sensor.h"
#include "sht30.h"

/* SHT30 单次测量：先发命令，再读 6 字节。 */

float read_temperature(void)
{
    uint8_t raw[6] = {0};
    esp_err_t err = sht30_read(SHT30_CMD_MEASURE, raw, sizeof(raw));
    if (err != ESP_OK) {
        return -999.0f;
    }

    /* TODO: add CRC check for SHT30 data */

    uint16_t raw_temp = ((uint16_t)raw[0] << 8) | raw[1];
    return -45.0f + 175.0f * ((float)raw_temp / 65535.0f);
}

float read_humidity(void)
{
    uint8_t raw[6] = {0};
    esp_err_t err = sht30_read(SHT30_CMD_MEASURE, raw, sizeof(raw));
    if (err != ESP_OK) {
        return -1.0f;
    }
    uint16_t raw_hum = ((uint16_t)raw[3] << 8) | raw[4];
    return 100.0f * ((float)raw_hum / 65535.0f);
}
