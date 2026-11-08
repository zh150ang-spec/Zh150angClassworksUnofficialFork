<template>
  <div :class="['setting-item-wrapper', { 'setting-item-developer': isDeveloperMode }]">
    <v-list-item :disabled="disabled" class="setting-item">
      <template #prepend>
        <v-icon :icon="settingIcon" :size="isDeveloperMode ? 'default' : 'large'" />
      </template>

      <v-list-item-title
        :class="['text-wrap', 'setting-title-row', { 'text-body-1': !isDeveloperMode }]"
      >
        <span>{{ displayTitle }}</span>
        <v-menu location="bottom" :close-on-content-click="true">
          <template #activator="{ props }">
            <v-btn
              :disabled="disabled"
              :class="[
                'setting-menu-btn',
                {
                  'setting-menu-btn-hover': !isDeveloperMode && isDefaultValue,
                  'setting-menu-btn-modified': !isDeveloperMode && !isDefaultValue,
                },
              ]"
              :icon="ICON.DOTS_VERTICAL"
              size="x-small"
              v-bind="props"
              variant="text"
            />
          </template>
          <v-list density="compact">
            <v-list-item v-if="isDeveloperMode" @click="copySettingId">
              <template #prepend>
                <v-icon :icon="ICON.KEY" size="small" />
              </template>
              <v-list-item-title>复制设置ID</v-list-item-title>
            </v-list-item>

            <v-list-item v-if="isDeveloperMode" @click="copySettingValue">
              <template #prepend>
                <v-icon :icon="ICON.CONTENT_COPY" size="small" />
              </template>
              <v-list-item-title>复制设置值</v-list-item-title>
            </v-list-item>

            <v-divider v-if="isDeveloperMode" />

            <v-list-item :disabled="isDefaultValue" @click="resetToDefault">
              <template #prepend>
                <v-icon :icon="ICON.RESTORE" size="small" />
              </template>
              <v-list-item-title>重置为默认值</v-list-item-title>
            </v-list-item>
          </v-list>
        </v-menu>
      </v-list-item-title>

      <v-list-item-subtitle v-if="isDeveloperMode" class="d-flex align-center text-wrap">
        <span class="text-body-small text-medium-emphasis">{{ settingKey }}</span>
      </v-list-item-subtitle>

      <template #append>
        <div class="d-flex flex-column flex-sm-row align-center">
          <div v-if="type !== 'string' || hasOptions">
            <v-switch
              v-if="type === 'boolean'"
              v-model="localValue"
              :disabled="disabled"
              color="primary"
              density="comfortable"
              hide-details
              @update:model-value="updateSetting"
            />

            <v-select
              v-else-if="type === 'string' && hasOptions"
              v-model="localValue"
              :disabled="disabled"
              :items="selectOptions"
              bg-color="surface"
              class="setting-select"
              density="compact"
              hide-details
              item-title="title"
              item-value="value"
              variant="outlined"
              @update:model-value="updateSetting"
            />

            <div v-else-if="type === 'number'" class="d-flex align-center">
              <v-btn
                :disabled="disabled || localValue <= minValue"
                :icon="ICON.MINUS"
                size="small"
                variant="text"
                @click="adjustValue(-stepValue)"
              />

              <v-text-field
                v-model.number="localValue"
                :disabled="disabled"
                :max="maxValue"
                :min="minValue"
                :step="stepValue"
                bg-color="surface"
                class="mx-2 setting-number-field"
                density="compact"
                hide-details
                style="width: 80px"
                type="number"
                variant="outlined"
                @update:model-value="onNumberInput"
                @blur="onNumberBlur"
              />

              <v-btn
                :disabled="disabled || localValue >= maxValue"
                :icon="ICON.PLUS"
                size="small"
                variant="text"
                @click="adjustValue(stepValue)"
              />
            </div>
          </div>
        </div>
      </template>
    </v-list-item>

    <!-- 文本框显示在下方 -->
    <div v-if="type === 'string' && !hasOptions" class="px-4 pb-2 pt-0">
      <v-text-field
        v-model="localValue"
        :disabled="disabled"
        bg-color="surface"
        class="setting-text-field mt-1"
        density="compact"
        hide-details
        variant="outlined"
        @update:model-value="updateSetting"
      />
    </div>
  </div>
</template>

<script>
import { ICON } from '@/utils/icons'
import {
  getSetting,
  setSetting,
  getSettingDefinition,
  resetSetting,
  watchSettings,
  coerceValueToType,
} from '@/utils/settings'
import { displayValueMappings, getDisplayValue } from '@/utils/settingsDisplay'

export default {
  name: 'SettingItem',

  props: {
    /**
     * 设置项的键名，例如 'display.cardHoverEffect'
     */
    settingKey: {
      type: String,
      required: true,
    },

    /**
     * 可选的自定义图标，如果不提供则使用默认图标
     */
    icon: {
      type: String,
      default: null,
    },

    /**
     * 是否禁用此设置项
     */
    disabled: {
      type: Boolean,
      default: false,
    },

    /**
     * 可选的自定义标题，如果不提供则使用定义中的描述或键名
     */
    title: {
      type: String,
      default: null,
    },

    /**
     * 可选的自定义描述，如果不提供则不显示描述
     */
    description: {
      type: String,
      default: null,
    },
  },
  emits: ['update', 'error'],

  data() {
    return {
      ICON,
      localValue: null,
      definition: null,
      type: null,
      selectOptions: [],
      hasOptions: false,
      minValue: 0,
      maxValue: 100,
      stepValue: 1,
      isDeveloperMode: false,
      unwatchSettings: null,
      numberInputTimer: null,
      fontFamilies: [
        { title: 'Arial', value: 'Arial, sans-serif' },
        { title: 'Calibri', value: 'Calibri, sans-serif' },
        { title: 'Cambria', value: 'Cambria, serif' },
        { title: 'Consolas', value: 'Consolas, monospace' },
        { title: 'Courier New', value: 'Courier New, monospace' },
        { title: 'Georgia', value: 'Georgia, serif' },
        { title: 'Helvetica', value: 'Helvetica, sans-serif' },
        { title: 'Segoe UI', value: 'Segoe UI, sans-serif' },
        { title: 'Times New Roman', value: 'Times New Roman, serif' },
        { title: 'Trebuchet MS', value: 'Trebuchet MS, sans-serif' },
        { title: 'Verdana', value: 'Verdana, sans-serif' },
        { title: 'Monospace', value: 'monospace' },
        { title: 'Sans-serif', value: 'sans-serif' },
        { title: 'Serif', value: 'serif' },
      ],
      // 默认图标映射，按设置类型
      defaultIcons: {
        boolean: ICON.TOGGLE_SWITCH_OUTLINE,
        number: ICON.NUMERIC_ICON,
        string: ICON.FORM_TEXTBOX,
      },
    }
  },

  computed: {
    displayTitle() {
      // 优先使用自定义标题
      if (this.title) {
        return this.title
      }

      // 其次使用定义中的描述
      if (this.definition && this.definition.description) {
        return this.definition.description
      }

      // 最后使用键名的最后一部分
      const parts = this.settingKey.split('.')
      return parts[parts.length - 1]
    },

    displayDescription() {
      if (this.description) {
        return this.description
      }

      return this.settingKey
    },

    isFontFamily() {
      return (
        this.settingKey.toLowerCase().includes('fontfamily') ||
        this.settingKey.toLowerCase().includes('font.family')
      )
    },

    // 判断当前值是否为默认值
    isDefaultValue() {
      if (!this.definition) return true

      // 对于对象或数组，需要进行深度比较
      if (typeof this.localValue === 'object' && this.localValue !== null) {
        return JSON.stringify(this.localValue) === JSON.stringify(this.definition.default)
      }

      return this.localValue === this.definition.default
    },

    // 获取设置项的图标
    settingIcon() {
      // 优先使用props中传入的图标
      if (this.icon) {
        return this.icon
      }

      // 其次使用定义中的图标
      if (this.definition && this.definition.icon) {
        return this.definition.icon
      }

      // 最后使用基于类型的默认图标
      return this.defaultIcons[this.type] || ICON.COG_OUTLINE
    },
  },

  created() {
    this.loadSetting()
    this.isDeveloperMode = getSetting('developer.enabled') || false
    this.unwatchSettings = watchSettings(() => {
      this.isDeveloperMode = getSetting('developer.enabled') || false
    })
  },

  beforeUnmount() {
    if (this.unwatchSettings) {
      this.unwatchSettings()
    }
  },

  methods: {
    loadSetting() {
      // 获取设置定义
      this.definition = getSettingDefinition(this.settingKey)

      if (!this.definition) {
        console.error(`未找到设置项定义: ${this.settingKey}`)
        return
      }

      // 设置类型
      this.type = this.definition.type

      // 加载设置值
      this.localValue = getSetting(this.settingKey)

      // 处理选项（对于字符串类型的设置）
      if (this.type === 'string') {
        // 检查是否有字体设置
        if (this.isFontFamily) {
          this.selectOptions = this.fontFamilies
          this.hasOptions = true
        }
        // 检查是否有显示值映射
        else if (this.settingKey in displayValueMappings) {
          const mapping = displayValueMappings[this.settingKey]
          this.selectOptions = Object.entries(mapping).map(([value, title]) => ({
            title,
            value,
          }))
          this.hasOptions = true
        }
        // 检查是否有验证函数中的选项
        else if (this.definition.validate) {
          const validateStr = this.definition.validate.toString()
          const match = validateStr.match(/\[(.*?)\]/)

          if (match) {
            const optionsStr = match[1]
            const options = optionsStr.split(',').map((opt) => {
              const cleaned = opt.trim().replace(/['"]/g, '')
              // 检查是否有显示值映射
              const displayValue = getDisplayValue(this.settingKey, cleaned)
              return {
                title: displayValue || cleaned,
                value: cleaned,
              }
            })

            if (options.length > 0) {
              this.selectOptions = options
              this.hasOptions = true
            }
          }
        }
      }

      // 数值范围：优先取设置定义里显式的 min / max / step。
      //
      // 旧实现只用正则解析 validate 函数源码（/value >= (\d+)/）。对没有 validate 的项、
      // 或写成 `value >= 1 && value` 的项，会静默退化成 0~100：于是默认 300 的
      // 「一言刷新间隔」一打开就超范围、加号按不动，看起来像这个控件被删掉了。
      if (this.type === 'number') {
        const definition = this.definition
        const validateStr =
          typeof definition.validate === 'function' ? definition.validate.toString() : ''
        const minMatch = validateStr.match(/value\s*>=\s*(\d+)/)
        const maxMatch = validateStr.match(/value\s*<=\s*(\d+)/)

        this.minValue = Number.isFinite(definition.min)
          ? definition.min
          : minMatch
            ? Number(minMatch[1])
            : 0

        this.maxValue = Number.isFinite(definition.max)
          ? definition.max
          : maxMatch
            ? Number(maxMatch[1])
            : Number.MAX_SAFE_INTEGER

        if (Number.isFinite(definition.step)) {
          this.stepValue = definition.step
        } else {
          const range = this.maxValue - this.minValue
          if (range > 10000) this.stepValue = 100
          else if (range > 100) this.stepValue = 10
          else if (range > 20) this.stepValue = 5
          else if (range > 10) this.stepValue = 2
          else this.stepValue = 1
        }

        // 存量值可能落在范围之外（旧版本按 0~100 存的 300）：只在显示层夹紧，
        // 用户不碰它就不会写回，避免「打开设置页就改了用户配置」。
        if (typeof this.localValue === 'number') {
          this.localValue = Math.min(this.maxValue, Math.max(this.minValue, this.localValue))
        }
      }
    },

    updateSetting(value) {
      // 确保值的类型正确
      let typedValue = coerceValueToType(value, this.definition.type)

      // 数字类型确保值在范围内
      if (this.type === 'number') {
        if (typedValue < this.minValue) typedValue = this.minValue
        if (typedValue > this.maxValue) typedValue = this.maxValue
      }

      // 保存设置
      const success = setSetting(this.settingKey, typedValue)

      if (success) {
        this.$emit('update', this.settingKey, typedValue)
      } else {
        // 如果保存失败，恢复原值
        this.localValue = getSetting(this.settingKey)
        this.$emit('error', this.settingKey)
      }
    },

    adjustValue(amount) {
      if (this.type !== 'number') return

      const newValue = this.localValue + amount

      if (newValue >= this.minValue && newValue <= this.maxValue) {
        this.localValue = newValue
        this.updateSetting(newValue)
      }
    },

    // 数字输入防抖：用户停止输入后自动保存
    onNumberInput() {
      if (this.numberInputTimer) {
        clearTimeout(this.numberInputTimer)
      }
      this.numberInputTimer = setTimeout(() => {
        this.updateSetting(this.localValue)
      }, 500)
    },

    // 输入框失去焦点时立即保存
    onNumberBlur() {
      if (this.numberInputTimer) {
        clearTimeout(this.numberInputTimer)
        this.numberInputTimer = null
      }
      this.updateSetting(this.localValue)
    },

    // 复制设置ID到剪贴板
    copySettingId() {
      navigator.clipboard
        .writeText(this.settingKey)
        .then(() => {
          this.showSnackbarMessage('设置ID已复制到剪贴板')
        })
        .catch((err) => {
          console.error('复制失败:', err)
        })
    },

    // 复制设置值到剪贴板
    copySettingValue() {
      let valueText

      if (typeof this.localValue === 'object' && this.localValue !== null) {
        valueText = JSON.stringify(this.localValue)
      } else {
        valueText = String(this.localValue)
      }

      navigator.clipboard
        .writeText(valueText)
        .then(() => {
          this.showSnackbarMessage('设置值已复制到剪贴板')
        })
        .catch((err) => {
          console.error('复制失败:', err)
        })
    },

    // 重置为默认值
    resetToDefault() {
      if (!this.definition) return

      resetSetting(this.settingKey)
      this.localValue = getSetting(this.settingKey)
      this.showSnackbarMessage('已重置为默认值')
      this.$emit('update', this.settingKey, this.localValue)
    },

    // 显示消息提示
    showSnackbarMessage(message) {
      this.$message?.success(message)
    },
  },
}
</script>

<style scoped>
.setting-item-wrapper {
  position: relative;
}

.setting-item {
  border-radius: 0.75rem;
  transition: background-color 0.15s cubic-bezier(0.32, 0.72, 0, 1);
}

.setting-item-developer .setting-item {
  min-height: 56px;
}

.setting-title-row {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

.setting-text-field,
.setting-select,
.setting-number-field {
  min-width: 180px;
  border-radius: 0.5rem;
}

.text-wrap {
  white-space: normal;
  overflow-wrap: break-word;
  word-break: break-word;
}

.setting-menu-btn {
  transition: opacity 0.15s cubic-bezier(0.32, 0.72, 0, 1);
}

/* 桌面端（支持悬停的设备） */
@media (hover: hover) {
  .setting-menu-btn-hover {
    opacity: 0;
  }

  .setting-item-wrapper:hover .setting-menu-btn-hover {
    opacity: 0.5;
  }

  .setting-menu-btn-modified {
    opacity: 0.4;
  }

  .setting-item-wrapper:hover .setting-menu-btn-modified {
    opacity: 0.6;
  }
}

/* 移动端（触屏设备，不支持悬停） */
@media (hover: none) {
  .setting-menu-btn-hover {
    opacity: 0.4;
  }

  .setting-menu-btn-modified {
    opacity: 0.5;
  }
}

@media (max-width: 600px) {
  .setting-item {
    flex-wrap: wrap;
  }
}
</style>
