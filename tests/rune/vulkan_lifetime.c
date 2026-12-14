// Isolate driver teardown from the Rune renderer. Run with one ICD selected.
#include <stdio.h>
#include <vulkan/vulkan.h>

#define CHECK(call) do { \
    VkResult result = (call); \
    if (result != VK_SUCCESS) { \
        fprintf(stderr, "%s returned %d\n", #call, result); \
        return 2; \
    } \
} while (0)

int main(void) {
    for (int i = 0; i < 2; ++i) {
        VkInstance instance;
        VkInstanceCreateInfo info = {.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO};
        CHECK(vkCreateInstance(&info, NULL, &instance));
        uint32_t count = 1;
        VkPhysicalDevice gpu;
        CHECK(vkEnumeratePhysicalDevices(instance, &count, &gpu));
        if (count != 1) {
            vkDestroyInstance(instance, NULL);
            return 2;
        }
        float priority = 1.0f;
        VkDeviceQueueCreateInfo queue = {
            .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
            .queueFamilyIndex = 0, .queueCount = 1, .pQueuePriorities = &priority,
        };
        VkDeviceCreateInfo create = {
            .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
            .queueCreateInfoCount = 1, .pQueueCreateInfos = &queue,
        };
        VkDevice device;
        CHECK(vkCreateDevice(gpu, &create, NULL, &device));
        vkDestroyDevice(device, NULL);
        vkDestroyInstance(instance, NULL);
    }
    puts("Destroyed two devices and instances");
    return 0;
}
