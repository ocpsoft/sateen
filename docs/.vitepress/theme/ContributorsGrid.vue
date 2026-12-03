<script setup lang="ts">
import { data as contributors } from '../data/contributors.data';
</script>

<template>
  <div class="sateen-contributors-grid">
    <a
      v-for="person in contributors"
      :key="person.login"
      class="sateen-contributor-card"
      :href="person.profileUrl"
      target="_blank"
      rel="noreferrer"
    >
      <img class="sateen-contributor-avatar" :src="person.avatar" :alt="person.name" loading="lazy" />
      <div class="sateen-contributor-name">{{ person.name }}</div>
      <div class="sateen-contributor-role">{{ person.role }}</div>
      <div class="sateen-contributor-handle">@{{ person.login }}</div>
    </a>
  </div>
</template>
