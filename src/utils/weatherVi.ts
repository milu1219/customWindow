import type { ComponentType } from "react";
import type { LucideProps } from "lucide-react";

export interface WeatherData {
  temperature: number | null;
  weatherCondition: string;
  weatherIcon: ComponentType<LucideProps>;
  cityName: string;
  tempUnit: string;
}

export function getWeatherConditionLabelVi(condition: string): string {
  switch (condition.toLowerCase().replace(/ /g, "")) {
    case "clear":
      return "Quang đãng";
    case "mostlyclear":
      return "Nắng nhẹ";
    case "partlycloudy":
      return "Có mây";
    case "overcast":
      return "Nhiều mây";
    case "foggy":
      return "Sương mù";
    case "drizzle":
    case "freezingdrizzle":
      return "Mưa phùn";
    case "rainy":
    case "freezingrain":
      return "Có mưa";
    case "rainshowers":
      return "Mưa rào";
    case "snowy":
    case "snowshowers":
      return "Có tuyết";
    case "stormy":
      return "Có dông";
    default:
      return condition || "Nhiều mây";
  }
}

export function formatWeatherTemp(temperature: number | null, tempUnit: string): string {
  const unitChar = tempUnit === "fahrenheit" ? "F" : "C";
  if (temperature === null || Number.isNaN(temperature)) {
    return `--°${unitChar}`;
  }
  return `${temperature}°${unitChar}`;
}
