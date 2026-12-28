"""Select entities (Day/Night Vision mode) for EZVIZ HP7 / CP7."""
from __future__ import annotations

import logging
import time
from typing import Any

from homeassistant.components.select import SelectEntity
from homeassistant.helpers.entity import DeviceInfo, EntityCategory
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

NIGHT_VISION_OPTIONS = ["auto", "day", "night"]


async def async_setup_entry(hass, entry, async_add_entities):
    """Set up EZVIZ HP7/CP7 select entities."""
    data = hass.data[DOMAIN][entry.entry_id]
    api = data["api"]
    serial = data["serial"]
    model = data.get("model") or "HP7"
    coordinator = data["coordinator"]

    entities: list[SelectEntity] = []
    if (coordinator.data or {}).get("night_vision_mode") is not None:
        entities.append(
            EzvizHp7NightVisionModeSelect(coordinator, api, serial, model=model)
        )

    if entities:
        async_add_entities(entities)


class EzvizHp7NightVisionModeSelect(CoordinatorEntity, SelectEntity):
    """Camera Day/Night ICR filter mode (auto, day/color, night/IR)."""

    _attr_has_entity_name = True
    _attr_entity_category = EntityCategory.CONFIG
    _attr_icon = "mdi:theme-light-dark"
    _attr_options = NIGHT_VISION_OPTIONS
    _attr_translation_key = "night_vision_mode"

    _OPTIMISTIC_GRACE = 20.0

    def __init__(
        self,
        coordinator,
        api,
        serial: str,
        *,
        model: str = "HP7",
    ) -> None:
        super().__init__(coordinator)
        self._api = api
        self._serial = serial
        self._model = model
        self._attr_unique_id = f"{DOMAIN}_{serial}_night_vision_mode"
        self._opt_value: str | None = None
        self._opt_until: float = 0.0

    @property
    def device_info(self) -> DeviceInfo:
        from .device_info import make_device_info
        return make_device_info(self._serial, self._model)

    @property
    def current_option(self) -> str | None:
        if time.monotonic() < self._opt_until and self._opt_value is not None:
            return self._opt_value
        val: Any = (self.coordinator.data or {}).get("night_vision_mode")
        if val in NIGHT_VISION_OPTIONS:
            return str(val)
        return None

    async def async_select_option(self, option: str) -> None:
        if option not in NIGHT_VISION_OPTIONS:
            return
        ok = await self.hass.async_add_executor_job(
            self._api.set_night_vision_mode, self._serial, option
        )
        if ok:
            self._opt_value = option
            self._opt_until = time.monotonic() + self._OPTIMISTIC_GRACE
            self.async_write_ha_state()
            await self.coordinator.async_request_refresh()
        else:
            _LOGGER.error(
                "EZVIZ HP7: set_night_vision_mode(%s, %s) failed",
                self._serial,
                option,
            )
