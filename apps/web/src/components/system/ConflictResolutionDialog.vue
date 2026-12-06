<template>
  <v-dialog :model-value="state.visible" max-width="720" persistent scrollable>
    <v-card>
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2" color="warning" :icon="ICON.ALERT_CIRCLE_OUTLINE" />
        数据冲突
      </v-card-title>

      <v-card-text>
        <p class="mb-3">
          {{ describeKey(state.key) }}在云端和本机都有改动。两边改的不是同一处时可以直接合并；
          改到同一处时需要你决定保留哪一份。
        </p>

        <v-alert v-if="!state.mergeable" class="mb-3" type="warning" variant="tonal">
          {{ state.reason }}。只能整份选择保留云端或本地。
        </v-alert>

        <template v-else>
          <v-alert class="mb-3" type="info" variant="tonal">
            可自动合并 {{ state.autoMerged }} 处；{{ state.conflicts.length }} 处需要你选择。
          </v-alert>

          <div v-for="item in state.conflicts" :key="pathKey(item.path)" class="mb-4">
            <div class="text-subtitle-2 mb-2">{{ describePath(item.path) }}</div>
            <v-radio-group
              :model-value="state.choices[pathKey(item.path)]"
              density="compact"
              hide-details
              @update:model-value="(value) => (state.choices[pathKey(item.path)] = value)"
            >
              <v-radio value="local">
                <template #label>
                  <span
                    >本机：<strong>{{ formatValue(item.local) }}</strong></span
                  >
                </template>
              </v-radio>
              <v-radio value="remote">
                <template #label>
                  <span
                    >云端：<strong>{{ formatValue(item.remote) }}</strong></span
                  >
                </template>
              </v-radio>
            </v-radio-group>
          </div>

          <div v-if="state.conflicts.length === 0" class="text-body-2 text-medium-emphasis">
            两边的改动没有重叠，合并后两边内容都会保留。
          </div>
        </template>
      </v-card-text>

      <v-divider />

      <v-card-actions>
        <v-btn color="neutral-surface" variant="text" @click="onUseRemote"> 整份用云端 </v-btn>
        <v-btn color="neutral-surface" variant="text" @click="onUseLocal"> 整份用本机 </v-btn>
        <v-spacer />
        <v-btn v-if="state.mergeable" color="primary" variant="elevated" @click="onMerge">
          应用合并并上传
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup>
import { ICON } from '@/utils/icons'
import { describePath } from '@/sync/threeWayMerge'
import {
  conflictState as state,
  resolveWithRemote,
  resolveWithLocal,
  resolveWithMerge,
} from '@/sync/conflictStore'
import { getPathKey } from '@/sync/threeWayMerge'

const pathKey = (path) => getPathKey(path)

function describeKey(key) {
  const match = /^classworks-data-(\d{4})(\d{2})(\d{2})$/.exec(key || '')
  if (match) return `${match[1]}-${match[2]}-${match[3]} 的作业板`
  return '这项数据'
}

function formatValue(value) {
  if (value === undefined || value === null) return '（没有）'
  if (typeof value === 'string') return value.length > 60 ? `${value.slice(0, 60)}…` : value
  if (Array.isArray(value)) return `${value.length} 项：${value.slice(0, 6).join('、') || '空'}`
  if (typeof value === 'object') return '（一组内容）'
  return String(value)
}

const onUseRemote = () => resolveWithRemote()
const onUseLocal = () => resolveWithLocal()
const onMerge = () => resolveWithMerge()
</script>
