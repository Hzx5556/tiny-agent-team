#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "wifi.h"
#include "mqtt_client.h"
#include "sensor.h"

#define DEVICE_ID "node-01"
#define MQTT_TOPIC_FMT "home/%s/temp"
#define SAMPLE_INTERVAL_MS 2000

static esp_mqtt_client_handle_t s_client = NULL;

static void mqtt_event_handler(void *args, esp_event_base_t base, int32_t id, void *data)
{
    /* 只处理连接成功事件，其余忽略。 */
    esp_mqtt_event_handle_t event = (esp_mqtt_event_handle_t)data;
    if (event->event_id == MQTT_EVENT_CONNECTED) {
        printf("MQTT connected\n");
    }
}

static void mqtt_app_start(void)
{
    esp_mqtt_client_config_t cfg = {
        .broker.address.uri = CONFIG_BROKER_URL,
    };
    s_client = esp_mqtt_client_init(&cfg);
    esp_mqtt_client_register_event(s_client, ESP_EVENT_ANY_ID, mqtt_event_handler, NULL);
    esp_mqtt_client_start(s_client);
}

void app_main(void)
{
    char topic[64];
    char payload[64];

    wifi_init_sta();
    mqtt_app_start();

    while (1) {
        float temp = read_temperature();
        snprintf(topic, sizeof(topic), MQTT_TOPIC_FMT, DEVICE_ID);
        snprintf(payload, sizeof(payload), "{\"temp\":%.1f}", temp);
        esp_mqtt_client_publish(s_client, topic, payload, 0, 1, 0);

        /* 阻塞整个任务 2 秒，再去读下一次。 */
        vTaskDelay(SAMPLE_INTERVAL_MS / portTICK_PERIOD_MS);
    }
}
