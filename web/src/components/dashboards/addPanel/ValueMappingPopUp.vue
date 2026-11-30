<!-- Copyright 2026 OpenObserve Inc.

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

     http:www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License. 
-->

<!-- eslint-disable vue/no-unused-components -->
<template>
  <ODialog
    :open="open"
    @update:open="
      (v) => {
        if (!v) cancelEdit();
      }
    "
    :title="t('dashboard.valueMappingsTitle')"
    size="md"
    :neutral-button-label="t('dashboard.valueMappingAddNew')"
    neutral-button-variant="outline"
    :primary-button-label="t('dashboard.valueMappingApply')"
    @click:neutral="addValueMapping"
    @click:primary="applyValueMapping"
    data-test="dashboard-value-mapping-popup"
  >
    <OButton
      v-if="canAddPercentagePreset"
      variant="outline"
      size="sm"
      class="mb-4"
      data-test="dashboard-value-mapping-percentage-preset"
      @click="addPercentagePreset"
    >
      {{ t("dashboard.valueMappingPercentagePreset") }}
    </OButton>
    <div class="mb-4">
      <ValueMappingList
        v-model="editedValueMapping"
        :pattern-errors="patternErrors"
        @remove="removeValueMappingByIndex"
      />
    </div>
    <div v-if="showMetricAlert" class="flex flex-col gap-4">
      <OSwitch
        v-model="alertEnabled"
        :label="t('dashboard.metricAlertEnabled')"
        data-test="dashboard-metric-alert-enabled"
      />
      <template v-if="alertEnabled">
        <OBanner v-if="minimumIntervalTooHigh" variant="warning">
          {{ t("dashboard.metricAlertIntervalUnsupported") }}
        </OBanner>
        <OBanner
          v-if="snapshotError"
          variant="warning"
          data-test="dashboard-metric-alert-snapshot-error"
        >
          {{ snapshotError }}
        </OBanner>
        <OInput
          v-model="alertThreshold"
          type="number"
          step="any"
          :label="t('dashboard.metricAlertThreshold')"
          :help-text="
            t(
              percentagePresetUnit === 'percent-1'
                ? 'dashboard.metricAlertThresholdPercentHelp'
                : 'dashboard.metricAlertThresholdHelp',
            )
          "
          :error="thresholdInvalid"
          :error-message="thresholdInvalid ? t('dashboard.metricAlertThresholdInvalid') : undefined"
          required
          data-test="dashboard-metric-alert-threshold"
        />
        <OSelect
          v-model="alertDestinations"
          :options="destinationOptions"
          :label="t('dashboard.metricAlertDestinations')"
          :loading="destinationsFetching"
          :error="destinationsInvalid"
          :error-message="
            destinationsInvalid ? t('dashboard.metricAlertDestinationsInvalid') : undefined
          "
          multiple
          required
          data-test="dashboard-metric-alert-destinations"
        />
        <OBanner v-if="destinationsFailed" variant="warning">
          {{ t("dashboard.metricAlertDestinationsLoadFailed") }}
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              data-test="dashboard-metric-alert-destinations-retry"
              @click="retryDestinations"
            >
              {{ t("common.retry") }}
            </OButton>
          </template>
        </OBanner>
      </template>
    </div>
  </ODialog>
</template>
<script lang="ts">
import { computed, ref, watch, defineComponent, onMounted, type PropType } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import type { SelectValue } from "@/lib/forms/Select/OSelect.types";
import type { Destination } from "@/ts/interfaces/alert";
import type {
  MetricAlertConfig,
  MetricAlertContext,
} from "@/composables/dashboard/metricAlert.types";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { metricAlertSnapshot } from "@/utils/dashboard/metricAlertSnapshot";
import ValueMappingList from "./ValueMappingList.vue";
import { valueMappingPatternErrors } from "./valueMappingErrors";
import { TEXT_SWATCHES } from "@/composables/dashboard/useColumnFormatting";

export default defineComponent({
  name: "ValueMappingPopUp",
  components: {
    ODialog,
    OButton,
    OBanner,
    OInput,
    OSelect,
    OSwitch,
    ValueMappingList,
  },
  props: {
    open: {
      type: Boolean,
      required: true,
    },
    valueMapping: {
      type: Array,
      default: () => [],
    },
    percentagePresetUnit: {
      type: String,
      default: null,
    },
    showMetricAlert: {
      type: Boolean,
      default: false,
    },
    metricAlert: {
      type: Object as PropType<MetricAlertConfig | null>,
      default: null,
    },
    metricAlertContext: {
      type: Object as PropType<MetricAlertContext | null>,
      default: null,
    },
    metricAlertPanel: {
      type: Object,
      default: null,
    },
  },
  emits: ["close", "save"],
  setup(props: any, { emit }) {
    const { t } = useI18nTyped();
    const store = useStore();
    const org = computed(() => store.state.selectedOrganization?.identifier ?? "");
    const destinations = useQuery(() => ({
      ...destinationsQuery(org.value, "alert"),
      enabled: !!org.value && props.open && props.showMetricAlert,
    }));
    const destinationsFetching = destinations.isFetching;
    const destinationsFailed = computed(() => !org.value || destinations.isError.value);
    const retryDestinations = () => destinations.refetch();
    const availableDestinations = computed<string[]>(() =>
      (destinations.data.value ?? [])
        .map((item: Destination) => item?.name)
        .filter((name: string) => typeof name === "string" && name.length > 0),
    );
    const selectedDestinations = ref<string[]>([]);
    const alertDestinations = computed<SelectValue[]>({
      get: () => selectedDestinations.value,
      set: (values) => {
        selectedDestinations.value = values.filter(
          (value): value is string => typeof value === "string",
        );
      },
    });
    const destinationOptions = computed(() =>
      [...new Set([...availableDestinations.value, ...selectedDestinations.value])].map((name) => ({
        label: raw(name),
        value: name,
      })),
    );
    const alertEnabled = ref(false);
    const alertThreshold = ref<string | number>("");
    const attemptedAlertSave = ref(false);
    const snapshotError = ref<I18nText | null>(null);
    const minimumIntervalTooHigh = computed(
      () => Number(store.state.zoConfig?.min_auto_refresh_interval ?? 0) > 60,
    );
    const thresholdValue = computed(() => {
      const text = String(alertThreshold.value).trim();
      const value = Number(text);
      return text && Number.isFinite(value) ? value : null;
    });
    const thresholdInvalid = computed(
      () => attemptedAlertSave.value && alertEnabled.value && thresholdValue.value === null,
    );
    const destinationsInvalid = computed(
      () =>
        attemptedAlertSave.value &&
        alertEnabled.value &&
        (selectedDestinations.value.length === 0 ||
          selectedDestinations.value.some((name) => !availableDestinations.value.includes(name))),
    );

    // editedValueMapping is populated by the watch below (on every open)
    const editedValueMapping = ref<any[]>([]);
    const patternErrors = ref<Record<number, I18nText>>({});
    const canAddPercentagePreset = computed(
      () =>
        ["percent", "percent-1"].includes(props.percentagePresetUnit) &&
        (editedValueMapping.value.length === 0 ||
          (editedValueMapping.value.length === 1 &&
            editedValueMapping.value[0].type === "value" &&
            String(editedValueMapping.value[0].value ?? "").trim() === "" &&
            !editedValueMapping.value[0].text &&
            !editedValueMapping.value[0].color &&
            !editedValueMapping.value[0].textColor)),
    );

    const addPercentagePreset = () => {
      if (!canAddPercentagePreset.value) return;
      const divisor = props.percentagePresetUnit === "percent-1" ? 100 : 1;
      editedValueMapping.value = [
        { type: "gte", value: "0", textColor: TEXT_SWATCHES[2] },
        { type: "gt", value: String(70 / divisor), textColor: TEXT_SWATCHES[3] },
        { type: "gte", value: String(80 / divisor), textColor: TEXT_SWATCHES[1] },
        { type: "gte", value: String(90 / divisor), textColor: TEXT_SWATCHES[0] },
      ];
    };

    // Deep-clone prop on every open so edits never leak back to the chart
    watch(
      () => props.open,
      (isOpen) => {
        if (isOpen) {
          patternErrors.value = {};
          attemptedAlertSave.value = false;
          snapshotError.value = null;
          alertEnabled.value = props.metricAlert?.enabled === true;
          alertThreshold.value = props.metricAlert?.threshold ?? "";
          selectedDestinations.value = [...(props.metricAlert?.destinations ?? [])];
          editedValueMapping.value = props.valueMapping?.length
            ? JSON.parse(JSON.stringify(props.valueMapping))
            : [{ type: "value", value: "", text: "", color: null }];
        }
      },
      { immediate: true },
    );

    const addValueMapping = () => {
      editedValueMapping.value.push({
        type: "value",
        value: "",
        pattern: "",
        from: "",
        to: "",
        text: "",
        color: null,
      });
    };

    const removeValueMappingByIndex = (index: number) => {
      editedValueMapping.value.splice(index, 1);
      patternErrors.value = {};
    };

    onMounted(() => {
      // if mappings is empty, add default value mapping
      if (editedValueMapping.value.length == 0) {
        addValueMapping();
      }
    });

    const applyValueMapping = () => {
      const errors = valueMappingPatternErrors(editedValueMapping.value, t);
      patternErrors.value = errors;
      if (Object.keys(errors).length > 0) return;
      attemptedAlertSave.value = true;
      snapshotError.value = null;
      if (
        props.showMetricAlert &&
        alertEnabled.value &&
        (thresholdValue.value === null ||
          minimumIntervalTooHigh.value ||
          destinationsFetching.value ||
          destinationsFailed.value ||
          destinationsInvalid.value)
      )
        return;
      let snapshot: { queries: MetricAlertConfig["queries"]; period: number } | undefined;
      if (props.showMetricAlert && alertEnabled.value) {
        const result = metricAlertSnapshot(props.metricAlertPanel, props.metricAlertContext);
        if (!result.ok) {
          const messages = {
            stale: t("dashboard.metricAlertSnapshotStale"),
            panel: t("dashboard.metricAlertPanelUnsupported"),
            time: t("dashboard.metricAlertTimeUnsupported"),
            query: t("dashboard.metricAlertQueryUnsupported"),
            stream: t("dashboard.metricAlertStreamUnsupported"),
          };
          snapshotError.value = messages[result.reason];
          return;
        }
        snapshot = { queries: result.queries, period: result.period };
      }
      const alert =
        props.showMetricAlert &&
        (props.metricAlert ||
          alertEnabled.value ||
          alertThreshold.value !== "" ||
          selectedDestinations.value.length)
          ? {
              ...props.metricAlert,
              enabled: alertEnabled.value,
              threshold: thresholdValue.value ?? props.metricAlert?.threshold ?? 0,
              destinations: [...selectedDestinations.value],
              ...snapshot,
            }
          : undefined;
      emit("save", editedValueMapping.value, alert, props.metricAlertContext);
    };

    const cancelEdit = () => {
      // Reset to last saved state so unsaved edits are discarded
      patternErrors.value = {};
      editedValueMapping.value = props.valueMapping?.length
        ? JSON.parse(JSON.stringify(props.valueMapping))
        : [{ type: "value", value: "", text: "", color: null }];
      emit("close");
    };

    return {
      t,
      canAddPercentagePreset,
      addPercentagePreset,
      addValueMapping,
      removeValueMappingByIndex,
      applyValueMapping,
      cancelEdit,
      editedValueMapping,
      patternErrors,
      alertEnabled,
      alertThreshold,
      alertDestinations,
      destinationOptions,
      destinationsFetching,
      destinationsFailed,
      retryDestinations,
      thresholdInvalid,
      destinationsInvalid,
      minimumIntervalTooHigh,
      snapshotError,
      cancel: "cancel",
    };
  },
});
</script>
