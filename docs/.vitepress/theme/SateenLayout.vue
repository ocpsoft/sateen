<script setup lang="ts">
import { useRoute } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import { nextTick, onMounted, onUnmounted, watch } from 'vue';
import { SiteOverlayScrollbarsController } from './overlay-scrollbars';

const { Layout } = DefaultTheme;
const route = useRoute();
const controller = new SiteOverlayScrollbarsController();

onMounted(() => {
  controller.mount();
});

watch(
  () => route.path,
  () => {
    void nextTick(() => {
      controller.scheduleSync();
    });
  }
);

onUnmounted(() => {
  controller.destroy();
});
</script>

<template>
  <Layout />
</template>
