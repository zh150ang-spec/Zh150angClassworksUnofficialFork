<template>
  <v-dialog v-model="dialog" max-width="600" scrollable>
    <v-card>
      <v-card-title>迁移到云端</v-card-title>
      <v-card-text style="height: 400px">
        <div v-if="loading" class="d-flex justify-center align-center fill-height">
          <v-progress-circular indeterminate color="primary" />
        </div>
        <div v-else-if="keys.length === 0" class="d-flex justify-center align-center fill-height">
          没有找到本地数据
        </div>
        <div v-else>
          <!-- Category Selection -->
          <v-list select-strategy="classic" class="mb-4">
            <v-list-subheader>选择数据类型</v-list-subheader>

            <v-list-item
              v-for="category in categories"
              :key="category.id"
              @click="toggleCategory(category)"
            >
              <template #prepend>
                <v-checkbox-btn
                  :model-value="getCategoryState(category)"
                  :indeterminate="getCategoryIndeterminate(category)"
                  @click.stop="toggleCategory(category)"
                />
              </template>
              <v-list-item-title>{{ category.label }}</v-list-item-title>
              <v-list-item-subtitle>
                {{ category.description }} ({{ getCategoryCount(category) }}
                项)
              </v-list-item-subtitle>
            </v-list-item>
          </v-list>

          <v-divider class="mb-4" />

          <!-- Individual Keys Expansion -->
          <v-expansion-panels>
            <v-expansion-panel title="详细数据列表">
              <v-expansion-panel-text>
                <v-list select-strategy="classic" density="compact">
                  <v-list-item v-for="key in keys" :key="key" :value="key">
                    <template #prepend>
                      <v-checkbox-btn v-model="selectedKeys" :value="key" />
                    </template>
                    <v-list-item-title>{{ key }}</v-list-item-title>
                  </v-list-item>
                </v-list>
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </div>
      </v-card-text>
      <v-divider />
      <v-card-actions>
        <div class="text-body-small ml-4 text-medium-emphasis">
          已选择 {{ selectedKeys.length }} 项
        </div>
        <v-spacer />
        <div class="d-flex gap-2">
          <v-btn color="neutral-surface" variant="elevated" @click="dialog = false"> 取消 </v-btn>
          <v-btn
            color="success"
            :loading="migrating"
            :disabled="selectedKeys.length === 0"
            variant="elevated"
            @click="migrate"
          >
            开始迁移
          </v-btn>
        </div>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <!-- Result Dialog -->
  <v-dialog v-model="resultDialog" max-width="500">
    <v-card>
      <v-card-title>迁移结果</v-card-title>
      <v-card-text>
        <div v-if="result">
          <p>总计: {{ result.summary.total }}</p>
          <p>成功: {{ result.summary.successful }}</p>
          <p>失败: {{ result.summary.failed }}</p>
          <p class="mt-3">{{ result.message }}</p>
          <p v-if="result.remainsInQueue" class="text-caption text-medium-emphasis">
            未上传的内容仍在本机队列中，网络恢复后会自动重试；若提示冲突，需要你选择保留哪一份。
          </p>
        </div>
        <div v-else-if="error">
          <p class="text-error">
            {{ error }}
          </p>
        </div>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn color="neutral-surface" variant="elevated" @click="resultDialog = false">
          关闭
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup>
import { ref, watch } from 'vue'
import { kvLocalProvider } from '@/utils/providers/kvLocalProvider'
import dataProvider from '@/utils/dataProvider'

const props = defineProps({
  modelValue: Boolean,
})

const emit = defineEmits(['update:modelValue'])

const dialog = ref(false)
const loading = ref(false)
const migrating = ref(false)
const keys = ref([])
const selectedKeys = ref([])
const resultDialog = ref(false)
const result = ref(null)
const error = ref(null)

const categories = [
  {
    id: 'student-list',
    label: '学生列表',
    description: 'classworks-list-main',
    matcher: (key) => key === 'classworks-list-main' || key.startsWith('classworks-list-main'),
  },
  {
    id: 'homework-data',
    label: '作业数据',
    description: 'classworks-data-*',
    matcher: (key) => key.startsWith('classworks-data-'),
  },
  {
    id: 'lists',
    label: '列表',
    description: 'classworks-list-*',
    matcher: (key) => key.startsWith('classworks-list-'),
  },
  {
    id: 'other',
    label: '其他',
    description: '所有其他键',
    matcher: (key) => !key.startsWith('classworks-data-') && !key.startsWith('classworks-list-'),
  },
]

watch(
  () => props.modelValue,
  (val) => {
    dialog.value = val
    if (val) {
      loadKeys()
    }
  },
)

watch(dialog, (val) => {
  emit('update:modelValue', val)
})

const loadKeys = async () => {
  loading.value = true
  try {
    const res = await kvLocalProvider.loadKeys({ limit: 100000 }) // 加载全部本地键用于迁移选择
    keys.value = res.keys || []
    selectedKeys.value = []
  } catch (e) {
    console.error(e)
  } finally {
    loading.value = false
  }
}

const getCategoryKeys = (category) => {
  return keys.value.filter(category.matcher)
}

const getCategoryCount = (category) => {
  return getCategoryKeys(category).length
}

const getCategoryState = (category) => {
  const catKeys = getCategoryKeys(category)
  if (catKeys.length === 0) return false
  const selectedCount = catKeys.filter((k) => selectedKeys.value.includes(k)).length
  return selectedCount === catKeys.length
}

const getCategoryIndeterminate = (category) => {
  const catKeys = getCategoryKeys(category)
  if (catKeys.length === 0) return false
  const selectedCount = catKeys.filter((k) => selectedKeys.value.includes(k)).length
  return selectedCount > 0 && selectedCount < catKeys.length
}

const toggleCategory = (category) => {
  const catKeys = getCategoryKeys(category)
  if (catKeys.length === 0) return

  const currentState = getCategoryState(category)

  const newSelectedKeys = new Set(selectedKeys.value)

  if (currentState) {
    // Unselect
    catKeys.forEach((k) => newSelectedKeys.delete(k))
  } else {
    // Select
    catKeys.forEach((k) => newSelectedKeys.add(k))
  }

  selectedKeys.value = Array.from(newSelectedKeys)
}

const migrate = async () => {
  migrating.value = true
  error.value = null
  result.value = null

  try {
    // 这条路径不再直接 POST `_batchimport`：那会绕开待发件箱，
    // 让云端与本地的版本基线脱节，下一次对账就把它当成「别人改过」。
    // 现在只是把用户选中的键标记为「显式覆盖云端」并排进队列，再由唯一的
    // 上传执行器推上去——用的还是同一条写路径、同一套错误处理。
    const total = selectedKeys.value.length
    let queued = 0
    for (const key of selectedKeys.value) {
      const accepted = await dataProvider.enqueueUpload(key)
      if (accepted) queued++
    }

    if (queued === 0) {
      throw new Error('选中的数据在本地不存在，无法上传')
    }

    const push = await dataProvider.syncAllToCloud()
    result.value = {
      summary: {
        total,
        successful: push.uploaded || 0,
        failed: Math.max(0, push.remaining || 0),
      },
      message: push.success ? '选中的数据已全部上传' : push.error?.message || '部分内容仍未上传',
      remainsInQueue: !push.success,
    }
    resultDialog.value = true
    dialog.value = false
  } catch (e) {
    console.error(e)
    error.value = e.message || '发生未知错误'
    resultDialog.value = true
  } finally {
    migrating.value = false
  }
}
</script>
